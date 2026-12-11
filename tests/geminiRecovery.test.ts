import assert from 'node:assert/strict';
import type { AISalesTurnInput, ProductSheet } from '../shared/types.ts';
import {
  classifyGeminiError,
  computeRetryDelayMs,
  DEFAULT_GEMINI_CALL_TIMEOUT_MS,
  DEFAULT_GEMINI_RETRY_DELAYS_MS,
  extractPendingInboundTurn,
  runIdempotentRequest,
  runWithConversationLock,
  type PendingInboundTurnMessage,
  type SanitizedGeminiErrorLog,
} from '../server/ai/geminiRecovery.ts';
import {
  clearGeminiModelVerificationCache,
  resolveModelCandidateChain,
} from '../server/ai/modelResolver.ts';
import {
  generateFollowupMessage,
  generateIntroInfoMessage,
  generateValidatedSalesReply,
  type GeminiRuntimeHooks,
} from '../server/ai/salesEngine.ts';

const TEST_PRODUCT: ProductSheet = {
  id: 'prod-1',
  name: 'Postres en Vaso Emprende desde Casa',
  isActive: true,
  description: 'Curso 100 % online para aprender a preparar postres en vaso desde cero.',
  price: 19,
  previousPrice: 49.9,
  currency: 'USD',
  benefits: ['Aprende desde cero', 'Ideal para emprender desde casa'],
  features: ['Más de 40 clases paso a paso', 'Acceso inmediato'],
  courseContent: 'Más de 40 clases paso a paso grabadas más una clase semanal en vivo por Zoom.',
  modules: ['Módulo 1: Bases y cremas', 'Módulo 2: Postres fríos en vaso'],
  bonuses: ['Recetario de coberturas', 'Guía de costos y precios'],
  guarantee: 'Garantía incondicional de 7 días',
  targetAudience: 'Personas que quieren emprender desde casa',
  faq: ['Acceso de por vida'],
  objections: ['No tengo experiencia previa'],
  testimonials: [],
  activePromotions: 'Precio promocional activo',
  affiliateLink: 'https://pay.hotmart.com/TEST123',
  extraInfo: '',
};

function makeValidReplyJson(
  replyText = '¡Sí! El *curso de postres en vaso* está pensado para aprender desde cero paso a paso. ¿Qué te gustaría saber primero? 😊',
) {
  return JSON.stringify({
    replyText,
    isThreePartPresentation: false,
    presentationMessage1: '',
    presentationMessage2: '',
    presentationMessage3: '',
    suggestedStatus: 'interesado',
    optOutDetected: false,
    linkIncluded: false,
    linkUrl: '',
    needsHumanReview: false,
    extractedCustomerName: '',
    extractedCustomerCity: '',
    extractedCustomerCountryCode: '',
    cityCountryAmbiguous: false,
    selectedMediaIds: [],
    reasoning: 'Respuesta de prueba válida.',
  });
}

function makeBaseInput(overrides: Partial<AISalesTurnInput> = {}): AISalesTurnInput {
  return {
    product: TEST_PRODUCT,
    productPrices: [],
    history: [
      { direction: 'entrante', sender: 'cliente', body: 'Hola' },
      { direction: 'saliente', sender: 'ia', body: '¡Hola! ¿Cómo te llamas y desde qué ciudad nos escribes?' },
    ],
    currentStatus: 'interesado',
    linkAlreadySent: false,
    introInfoAlreadySent: true,
    latestCustomerMessages: ['¿Sirve si no tengo experiencia?'],
    primaryModel: 'gemini-3.1-flash-lite',
    fallbackModel: '',
    ...overrides,
  };
}

function makeHttpError(status: number, message: string, headers?: Record<string, string>) {
  const err = new Error(message) as Error & {
    status?: number;
    headers?: Record<string, string>;
  };
  err.status = status;
  if (headers) err.headers = headers;
  return err;
}

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS: ${name}`);
    } catch (err) {
      console.error(`FAIL: ${name}`);
      throw err;
    }
  }

  // Case A: Gemini responds normally
  await test('Caso A: Gemini responde normalmente en el primer intento', async () => {
    const recordedSleeps: number[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(makeBaseInput(), hooks);
    assert.equal(calls, 1);
    assert.equal(recordedSleeps.length, 0);
    assert.equal(res.aiUnavailable, false);
    assert.equal(res.validatorPassed, true);
    assert.ok(res.replyText.includes('curso de postres en vaso'));
    assert.equal(res.attemptsLog.length, 1);
    assert.equal(res.attemptsLog[0].ok, true);
  });

  // Case B: Gemini returns 503 once and succeeds on 1st retry (1000ms)
  await test('Caso B: Gemini devuelve 503 una vez y se recupera en el primer reintento (1s)', async () => {
    const recordedSleeps: number[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      jitterFn: () => 0.4, // +100ms jitter
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            if (calls === 1) {
              throw makeHttpError(
                503,
                '503 UNAVAILABLE. "This model is currently experiencing high demand. Please try again later."',
              );
            }
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(makeBaseInput(), hooks);
    assert.equal(calls, 2);
    assert.equal(recordedSleeps.length, 1);
    assert.equal(recordedSleeps[0], 1100); // 1000ms base + 100ms jitter
    assert.equal(res.aiUnavailable, false);
    assert.equal(res.validatorPassed, true);
    assert.equal(res.attemptsLog.length, 2);
    assert.equal(res.attemptsLog[0].statusCode, 503);
    assert.equal(res.attemptsLog[1].ok, true);
  });

  // Case C: Gemini returns 503 twice and succeeds on 3rd attempt (1s -> 2s)
  await test('Caso C: Gemini devuelve 503 dos veces y responde en el tercer intento (1s, 2s)', async () => {
    const recordedSleeps: number[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            if (calls <= 2) {
              throw makeHttpError(
                503,
                '503 UNAVAILABLE: This model is currently experiencing high demand.',
              );
            }
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(makeBaseInput(), hooks);
    assert.equal(calls, 3);
    assert.deepEqual(recordedSleeps, [1000, 2000]);
    assert.equal(res.aiUnavailable, false);
    assert.equal(res.validatorPassed, true);
    assert.equal(res.attemptsLog.length, 3);
  });

  // Case D: Gemini returns 503 on all attempts -> max 3 attempts per model (1s, 2s), graceful error, status preserved, sanitized log
  await test('Caso D: Gemini devuelve 503 en todos los intentos -> máximo 3 intentos por modelo (1s, 2s), registra log seguro y conserva estado', async () => {
    const recordedSleeps: number[] = [];
    const loggedErrors: SanitizedGeminiErrorLog[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      jitterFn: () => 0,
      onErrorLogged: (entry) => {
        loggedErrors.push(entry);
      },
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            throw makeHttpError(
              503,
              '503 UNAVAILABLE for key=AIzaSyFakeSecretKey1234567890 phone=+573001234567: This model is currently experiencing high demand.',
            );
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      makeBaseInput({ currentStatus: 'interesado' }),
      hooks,
    );

    assert.equal(calls, 3); // 1 initial + 2 retries = max 3 attempts per model
    assert.deepEqual(recordedSleeps, [...DEFAULT_GEMINI_RETRY_DELAYS_MS]); // [1000, 2000]
    assert.equal(res.aiUnavailable, true);
    assert.equal(res.replyText, '');
    assert.equal(res.friendlyErrorMessage, undefined);
    assert.equal(res.suggestedStatus, 'interesado'); // NOT overwritten to seguimiento_pendiente
    assert.equal(res.escalatedToHuman, false);
    assert.equal(res.errorHttpStatus, 503);
    assert.equal(res.errorType, 'SERVICE_UNAVAILABLE');
    assert.equal(res.isTemporaryError, true);

    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0].httpStatus, 503);
    assert.equal(loggedErrors[0].isTemporary, true);
    assert.ok(!loggedErrors[0].message.includes('AIzaSyFakeSecretKey1234567890'));
    assert.ok(!loggedErrors[0].message.includes('+573001234567'));
  });

  // Case E: Gemini returns 429 (with Retry-After support)
  await test('Caso E: Gemini devuelve 429 RESOURCE_EXHAUSTED con Retry-After y se recupera', async () => {
    const recordedSleeps: number[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            if (calls === 1) {
              throw makeHttpError(429, '429 RESOURCE_EXHAUSTED: rate limit exceeded', {
                'Retry-After': '3',
              });
            }
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(makeBaseInput(), hooks);
    assert.equal(calls, 2);
    assert.equal(recordedSleeps[0], 3000); // Respected Retry-After: 3s > 1s base delay
    assert.equal(res.aiUnavailable, false);
    assert.equal(res.validatorPassed, true);

    // Also test Retry-After cap (never waits > 15s)
    assert.equal(computeRetryDelayMs(1000, 60_000, () => 0), 15_000);
  });

  // Case F: Timeout occurs (real promise timeout + 504 retry)
  await test('Caso F: Timeout en llamada a Gemini dispara 504/GEMINI_TIMEOUT, reintenta y se recupera', async () => {
    const recordedSleeps: number[] = [];
    let calls = 0;
    const hooks: GeminiRuntimeHooks = {
      timeoutMsOverride: 30,
      sleepFn: async (ms) => {
        recordedSleeps.push(ms);
      },
      jitterFn: () => 0,
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            if (calls === 1) {
              await new Promise((resolve) => setTimeout(resolve, 120));
              return { text: makeValidReplyJson() } as never;
            }
            return { text: makeValidReplyJson() } as never;
          },
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(makeBaseInput(), hooks);
    assert.equal(calls, 2);
    assert.equal(recordedSleeps.length, 1);
    assert.equal(recordedSleeps[0], 1000);
    assert.equal(res.attemptsLog[0].statusCode, 504);
    assert.equal(res.aiUnavailable, false);
    assert.equal(res.validatorPassed, true);
  });

  // Case G: Customer sends another message after an error -> conversation continues cleanly
  await test('Caso G: Cliente envía otro mensaje después de un error y la conversación continúa sin perder historial ni duplicar', async () => {
    // 1. Prior turn failed silently after saving customer's message (no error notice sent to customer)
    const messagesAfterFailure: PendingInboundTurnMessage[] = [
      { id: 'm1', direction: 'entrante', sender: 'cliente', body: 'Hola' },
      { id: 'm2', direction: 'saliente', sender: 'ia', body: '¡Hola! ¿Cómo te llamas?', status: 'welcome_message' },
      { id: 'm3', direction: 'entrante', sender: 'cliente', body: 'Me llamo Ana, ¿cómo son las clases?' },
      // 2. Customer sends a new message after the silent failure
      { id: 'm5', direction: 'entrante', sender: 'cliente', body: 'Y cuánto dura el acceso?' },
    ];

    const pending = extractPendingInboundTurn(messagesAfterFailure);
    assert.equal(pending.hasPendingInbound, true);
    // Both unanswered inbound messages (m3 and m5) are preserved cleanly!
    assert.deepEqual(
      pending.pendingMessages.map((m) => m.id),
      ['m3', 'm5'],
    );
    assert.equal(pending.historyBefore.length, 2);

    // 3. Gemini now responds cleanly using full preserved history + pending messages
    const hooks: GeminiRuntimeHooks = {
      sleepFn: async () => undefined,
      aiClientOverride: {
        models: {
          generateContent: async () =>
            ({
              text: makeValidReplyJson(
                'Hola Ana, son más de 40 clases paso a paso grabadas para ver a tu ritmo y una clase en vivo semanal por Zoom. ¿Te gustaría saber más? 😊',
              ),
            }) as never,
        } as never,
      },
    };

    const res = await generateValidatedSalesReply(
      makeBaseInput({
        history: pending.historyBefore,
        latestCustomerMessages: pending.pendingMessages.map((m) => m.body),
      }),
      hooks,
    );

    assert.equal(res.aiUnavailable, false);
    assert.equal(res.validatorPassed, true);
    assert.ok(res.replyText.includes('Ana'));

    // 4. Once AI reply is persisted, retrying again must NOT find pending inbound messages (zero duplicates!)
    const messagesAfterRecovery: PendingInboundTurnMessage[] = [
      ...messagesAfterFailure,
      { id: 'm6', direction: 'saliente', sender: 'ia', body: res.replyText, status: 'sent' },
    ];
    const afterRecoveryPending = extractPendingInboundTurn(messagesAfterRecovery);
    assert.equal(afterRecoveryPending.hasPendingInbound, false);
    assert.equal(afterRecoveryPending.latestAnsweredReply?.id, 'm6');
  });

  // Extra checks: HTTP 500, 502 temporary vs HTTP 400, 401, 404 permanent
  await test('Clasificación de errores temporales (429, 500, 502, 503, 504) vs permanentes (400, 401, 404)', async () => {
    for (const code of [429, 500, 502, 503, 504]) {
      const cls = classifyGeminiError(makeHttpError(code, `HTTP ${code}`));
      assert.equal(cls.isTemporary, true, `Expected ${code} to be temporary`);
      assert.equal(cls.httpStatus, code);
    }

    for (const code of [400, 401, 403, 404]) {
      const cls = classifyGeminiError(makeHttpError(code, `HTTP ${code}`));
      assert.equal(cls.isTemporary, false, `Expected ${code} to be permanent`);
      assert.equal(cls.httpStatus, code);
    }

    // Permanent 400 error does NOT retry 3 times
    let calls = 0;
    const logged: SanitizedGeminiErrorLog[] = [];
    const res = await generateValidatedSalesReply(makeBaseInput(), {
      sleepFn: async () => undefined,
      onErrorLogged: (e) => logged.push(e),
      aiClientOverride: {
        models: {
          generateContent: async () => {
            calls += 1;
            throw makeHttpError(400, '400 INVALID_ARGUMENT');
          },
        } as never,
      },
    });
    assert.equal(calls, 1);
    assert.equal(res.aiUnavailable, true);
    assert.equal(res.isTemporaryError, false);
    assert.equal(logged.length, 1);
  });

  // Extra check: intro_info and followup also retry 503 cleanly
  await test('intro_info y followup también reintentan 503 y manejan fallos sin bloquear estado', async () => {
    let introCalls = 0;
    const introFailRes = await generateIntroInfoMessage(
      {
        product: TEST_PRODUCT,
        priceFlow: 'ask_first',
      },
      {
        sleepFn: async () => undefined,
        onErrorLogged: () => undefined,
        aiClientOverride: {
          models: {
            generateContent: async () => {
              introCalls += 1;
              throw makeHttpError(502, '502 Bad Gateway');
            },
          } as never,
        },
      },
    );
    assert.equal(introCalls, 3);
    assert.equal(introFailRes.aiUnavailable, true);
    assert.equal(introFailRes.friendlyErrorMessage, undefined);

    let followupCalls = 0;
    const followupOkRes = await generateFollowupMessage(
      {
        followupType: 'followup_1',
        product: TEST_PRODUCT,
        history: [{ direction: 'entrante', sender: 'cliente', body: 'Hola' }],
        linkAlreadySent: false,
        currentStatus: 'interesado',
      },
      {
        sleepFn: async () => undefined,
        aiClientOverride: {
          models: {
            generateContent: async () => {
              followupCalls += 1;
              if (followupCalls === 1) {
                throw makeHttpError(500, '500 INTERNAL');
              }
              return {
                text: JSON.stringify({
                  replyText: 'Hola, ¿pudiste revisar los detalles del curso para empezar? 😊',
                  reasoning: 'Seguimiento 1 válido.',
                }),
              } as never;
            },
          } as never,
        },
      },
    );
    assert.equal(followupCalls, 2);
    assert.equal(followupOkRes.aiUnavailable, false);
    assert.equal(followupOkRes.validatorPassed, true);
  });

  // Extra check: concurrency lock & idempotency
  await test('Control de concurrencia por conversación e idempotencia evitan duplicados simultáneos', async () => {
    const events: string[] = [];
    const p1 = runWithConversationLock('conv-lock-1', async () => {
      events.push('start-1');
      await new Promise((r) => setTimeout(r, 25));
      events.push('end-1');
      return 1;
    });
    const p2 = runWithConversationLock('conv-lock-1', async () => {
      events.push('start-2');
      events.push('end-2');
      return 2;
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, 1);
    assert.equal(r2, 2);
    assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2']);

    let executedCount = 0;
    const idem1 = runIdempotentRequest('client-req-xyz', async () => {
      executedCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, id: 'msg-99' };
    });
    const idem2 = runIdempotentRequest('client-req-xyz', async () => {
      executedCount += 1;
      return { ok: true, id: 'msg-100' };
    });

    const [ir1, ir2] = await Promise.all([idem1, idem2]);
    assert.equal(executedCount, 1);
    assert.deepEqual(ir1, ir2);
  });

  // Extra check: separation of Gemini generation from WhatsApp send
  await test('Separación de generación Gemini y envío WhatsApp (0 envíos si Gemini falla)', async () => {
    let whatsappSentCount = 0;
    const sendWhatsAppIfGenerated = async (shouldFailGemini: boolean) => {
      const aiRes = await generateValidatedSalesReply(makeBaseInput(), {
        sleepFn: async () => undefined,
        onErrorLogged: () => undefined,
        aiClientOverride: {
          models: {
            generateContent: async () => {
              if (shouldFailGemini) {
                throw makeHttpError(503, '503 UNAVAILABLE');
              }
              return { text: makeValidReplyJson() } as never;
            },
          } as never,
        },
      });
      if (aiRes.aiUnavailable || !aiRes.replyText) {
        return { sent: false, aiRes };
      }
      whatsappSentCount += 1;
      return { sent: true, aiRes };
    };

    const failAttempt = await sendWhatsAppIfGenerated(true);
    assert.equal(failAttempt.sent, false);
    assert.equal(whatsappSentCount, 0);

    const recoveryAttempt = await sendWhatsAppIfGenerated(false);
    assert.equal(recoveryAttempt.sent, true);
    assert.equal(whatsappSentCount, 1);
  });

  await test('Timeout de 25s, propagación de AbortSignal y uso exclusivo de gemini-3.1-flash-lite sin cambiar a modelos alternativos', async () => {
    assert.equal(DEFAULT_GEMINI_CALL_TIMEOUT_MS, 25_000);

    clearGeminiModelVerificationCache();
    const chain = await resolveModelCandidateChain({
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-4-hydrogen',
      skipModelListCache: true,
      ai: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
              { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
            ],
          }),
        },
      } as never,
    });
    assert.deepEqual(chain.candidates, ['gemini-3.1-flash-lite']);
    assert.ok(chain.skippedModels.some((s) => s.model === 'gemini-4-hydrogen'));

    // Si gemini-3.1-flash-lite no está disponible, NO sustituye silenciosamente por gemini-4-hydrogen
    const unavailableChain = await resolveModelCandidateChain({
      primaryModel: 'gemini-3.1-flash-lite',
      fallbackModel: 'gemini-4-hydrogen',
      skipModelListCache: true,
      ai: {
        models: {
          list: async () => ({
            page: [
              { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
            ],
          }),
        },
      } as never,
    });
    assert.deepEqual(unavailableChain.candidates, []);

    const seenSignals: Array<{ model: string; signal?: AbortSignal }> = [];
    const seenConsoleErrors: string[] = [];
    const seenConsoleWarns: string[] = [];
    const origConsoleError = console.error;
    const origConsoleWarn = console.warn;
    console.error = (...args: unknown[]) => {
      seenConsoleErrors.push(args.map(String).join(' '));
    };
    console.warn = (...args: unknown[]) => {
      seenConsoleWarns.push(args.map(String).join(' '));
    };

    try {
      let attempt = 0;
      const res = await generateValidatedSalesReply(
        makeBaseInput({
          primaryModel: 'gemini-3.1-flash-lite',
          fallbackModel: 'gemini-4-hydrogen',
        }),
        {
          timeoutMsOverride: 30,
          skipModelListCache: true,
          sleepFn: async () => undefined,
          jitterFn: () => 0,
          aiClientOverride: {
            models: {
              list: async () => ({
                page: [
                  { name: 'models/gemini-3.1-flash-lite', supportedActions: ['generateContent'] },
                  { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
                ],
              }),
              generateContent: async (args: {
                model: string;
                config?: { abortSignal?: AbortSignal };
              }) => {
                attempt += 1;
                seenSignals.push({ model: args.model, signal: args.config?.abortSignal });
                assert.equal(args.model, 'gemini-3.1-flash-lite');
                if (attempt === 1) {
                  await new Promise((resolve) => setTimeout(resolve, 120));
                  return { text: makeValidReplyJson() } as never;
                }
                return { text: makeValidReplyJson() } as never;
              },
            } as never,
          },
        },
      );

      assert.equal(res.aiUnavailable, false);
      assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
      assert.equal(res.fallbackTriggered, false);
      assert.deepEqual(
        seenSignals.map((s) => s.model),
        ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite'],
      );
      assert.ok(seenSignals[0].signal instanceof AbortSignal);
      assert.equal(seenSignals[0].signal?.aborted, true);
      assert.equal(seenSignals[1].signal?.aborted, false);
      assert.equal(
        seenConsoleErrors.filter((m) => m.includes('[GeminiError]')).length,
        0,
      );
      assert.equal(
        seenConsoleWarns.filter((m) => m.includes('[GeminiFallback]')).length,
        0,
      );
    } finally {
      console.error = origConsoleError;
      console.warn = origConsoleWarn;
    }
  });

  console.log(`\nALL ${passed} RECOVERY TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
