import type {
  AISalesTurnResult,
  MessageRecord,
  ScheduledTaskRecord,
} from '../../shared/types.ts';
import {
  buildResponseTimingAttemptMeta,
  extractPendingInboundTurn,
  getBackgroundRecoveryDelayMs,
  MAX_BACKGROUND_RECOVERY_ATTEMPTS,
  resolveGeminiRetryPolicy,
} from '../ai/geminiRecovery.ts';
import { defaultRecoveryStore, type RecoveryStore } from '../ai/recoveryStore.ts';
import {
  processDueAiRecoveryJobs,
  reconcileOrphanedSimulatorInboundOnBoot,
  summarizeFirstFailedError,
} from '../ai/silentRecoveryCoordinator.ts';
import { checkPublicImageUrlAccessible } from '../ai/mediaAvailability.ts';
import {
  generateFollowupMessage,
  generateIntroInfoMessage,
} from '../ai/salesEngine.ts';
import { resolveTurnProductSelection } from '../ai/productResolver.ts';
import {
  claimScheduledTaskAtomically,
  closeConversationTemporarily,
  DatabasePendingConfigError,
  getDuePendingTasks,
  getEligibleMediaForTurn,
  getMultiProductRuntimeCatalog,
  getScheduledTaskExecutionContext,
  hasPendingFollowupsForCustomer,
  markConversationHumanAttention,
  markCustomerCommercialStatus,
  markScheduledTaskFinalStatus,
  recordConversationMediaError,
  recordMediaSend,
  recordResponseTiming,
  saveMessageAndTouchConversation,
} from '../db/repository.ts';
import { isSupabaseConfigured } from '../db/supabaseClient.ts';
import type { WhatsAppProvider } from '../whatsapp/provider.ts';
import {
  getNextAllowedTimeAfterQuietHours,
  isTimeInQuietHours,
  type QuietHoursConfig,
} from './quietHours.ts';

const POLL_INTERVAL_MS = 5_000;
const MAX_TASK_DELAY_MS = 60 * 60 * 1000;
const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TOTAL_ATTEMPTS = MAX_BACKGROUND_RECOVERY_ATTEMPTS + 1;
const PRESENTATION_GAP_MS = 1500;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TaskExecutionOutcome {
  executed: boolean;
  reason: string;
  aiResult?: AISalesTurnResult;
  savedReply?: MessageRecord | null;
}

export interface SchedulerExecutionDeps {
  claimScheduledTaskAtomically: typeof claimScheduledTaskAtomically;
  getMultiProductRuntimeCatalog: typeof getMultiProductRuntimeCatalog;
  getScheduledTaskExecutionContext: typeof getScheduledTaskExecutionContext;
  markScheduledTaskFinalStatus: typeof markScheduledTaskFinalStatus;
  markConversationHumanAttention: typeof markConversationHumanAttention;
  markCustomerCommercialStatus: typeof markCustomerCommercialStatus;
  closeConversationTemporarily: typeof closeConversationTemporarily;
  hasPendingFollowupsForCustomer: typeof hasPendingFollowupsForCustomer;
  saveMessageAndTouchConversation: typeof saveMessageAndTouchConversation;
  recordResponseTiming: typeof recordResponseTiming;
  recordMediaSend: typeof recordMediaSend;
  recordConversationMediaError: typeof recordConversationMediaError;
  getEligibleMediaForTurn: typeof getEligibleMediaForTurn;
  generateIntroInfoMessage: typeof generateIntroInfoMessage;
  generateFollowupMessage: typeof generateFollowupMessage;
  recoveryStore: Pick<
    RecoveryStore,
    'listRecoveryJobs' | 'recordScheduledTaskFailureOrRecovery'
  >;
}

const DEFAULT_SCHEDULER_DEPS: SchedulerExecutionDeps = {
  claimScheduledTaskAtomically,
  getMultiProductRuntimeCatalog,
  getScheduledTaskExecutionContext,
  markScheduledTaskFinalStatus,
  markConversationHumanAttention,
  markCustomerCommercialStatus,
  closeConversationTemporarily,
  hasPendingFollowupsForCustomer,
  saveMessageAndTouchConversation,
  recordResponseTiming,
  recordMediaSend,
  recordConversationMediaError,
  getEligibleMediaForTurn,
  generateIntroInfoMessage,
  generateFollowupMessage,
  recoveryStore: defaultRecoveryStore,
};

export interface ProcessTaskOptions {
  ignoreQuietHoursCheck?: boolean;
  deps?: Partial<SchedulerExecutionDeps>;
}

export async function processSingleScheduledTask(
  task: ScheduledTaskRecord,
  provider: WhatsAppProvider,
  options?: ProcessTaskOptions,
): Promise<TaskExecutionOutcome> {
  const d: SchedulerExecutionDeps = {
    ...DEFAULT_SCHEDULER_DEPS,
    ...(options?.deps || {}),
  };

  const claimed = await d.claimScheduledTaskAtomically(task);
  if (!claimed) {
    return { executed: false, reason: 'Tarea reclamada previamente por otra instancia.' };
  }

  try {
    const nowMs = Date.now();
    const runAtMs = new Date(claimed.runAt).getTime();
    if (Number.isFinite(runAtMs) && nowMs - runAtMs > MAX_TASK_DELAY_MS) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Tarea cancelada por tener más de 60 minutos de retraso.',
      };
    }

    if (
      claimed.taskType !== 'intro_info' &&
      claimed.taskType !== 'followup_1' &&
      claimed.taskType !== 'followup_2' &&
      claimed.taskType !== 'followup_3' &&
      claimed.taskType !== 'followup_4'
    ) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: `Tipo de tarea desconocido (${claimed.taskType}).`,
      };
    }

    const dbReadStartedAt = performance.now();
    const [{ activeProduct, allProducts, activeCatalog, allPrices, settings }, ctx] = await Promise.all([
      d.getMultiProductRuntimeCatalog(),
      d.getScheduledTaskExecutionContext(claimed),
    ]);
    let dbReadMs = Math.round(performance.now() - dbReadStartedAt);

    const { customer, conversation, messages, alreadySentIntroInfo, customerMemory } = ctx;

    if (!customer || !conversation || !activeProduct) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Falta cliente, conversación o producto activo; tarea cancelada.',
      };
    }

    const inboundMsgsForSelection = messages.filter((m) => m.direction === 'entrante');
    const selection = resolveTurnProductSelection({
      allProducts,
      activeProduct,
      conversationProductId: conversation.productId,
      customerMemory,
      latestCustomerMessages: inboundMsgsForSelection.slice(-1).map((m) => m.body),
      history: messages.map((m) => ({
        direction: m.direction,
        sender: m.sender,
        body: m.body,
      })),
    });
    const convProduct = selection.resolvedProduct;
    const convProductPrices = allPrices.filter((pp) => pp.productId === convProduct.id);
    const otherProducts = allProducts.filter((p) => p.id !== convProduct.id);

    const isSimulator =
      conversation.isSimulator ||
      customer.source.toLowerCase() === 'simulator' ||
      customer.phone === 'SIMULADOR';

    // Validate 24h WhatsApp customer window
    const inboundMsgs = messages.filter((m) => m.direction === 'entrante');
    const latestInboundIso =
      inboundMsgs[inboundMsgs.length - 1]?.createdAt ||
      conversation.lastCustomerMessageAt ||
      customer.lastMessageAt;

    if (!latestInboundIso) {
      await markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Sin marca temporal de mensaje entrante para validar ventana de 24 horas.',
      };
    }

    const lastInboundMs = new Date(latestInboundIso).getTime();
    const maxFollowupWindowMs = Math.max(
      WHATSAPP_WINDOW_MS,
      (Math.max(settings.followup4Hours || 48, 48) + 48) * 60 * 60 * 1000,
    );
    if (!isSimulator && (!Number.isFinite(lastInboundMs) || nowMs - lastInboundMs > maxFollowupWindowMs)) {
      await markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Fuera de la ventana permitida para seguimientos automáticos.',
      };
    }

    // Branch A: intro_info
    if (claimed.taskType === 'intro_info') {
      if (!customer.aiActive || customer.optOut || alreadySentIntroInfo) {
        await markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'cancelled',
          attempts: claimed.attempts,
        });
        return {
          executed: false,
          reason: 'Cliente con ai_active=false, opt_out=true o intro_info ya enviado.',
        };
      }

      const welcomeIdx = messages.findIndex((m) => m.status === 'welcome_message');
      if (welcomeIdx < 0) {
        await markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'cancelled',
          attempts: claimed.attempts,
        });
        return {
          executed: false,
          reason: 'No se encontró el mensaje de bienvenida previo.',
        };
      }

      const afterWelcome = messages.slice(welcomeIdx + 1);
      const hasCustomerReplyAfterWelcome = afterWelcome.some((m) => m.direction === 'entrante');
      const hasOutboundAfterWelcome = afterWelcome.some((m) => m.direction === 'saliente');

      if (hasCustomerReplyAfterWelcome || hasOutboundAfterWelcome) {
        await markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'cancelled',
          attempts: claimed.attempts,
        });
        return {
          executed: false,
          reason: 'El cliente ya respondió o la conversación continuó después de la bienvenida.',
        };
      }

      if (activeCatalog.length > 1 && selection.needsClarification) {
        await markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'cancelled',
          attempts: claimed.attempts,
        });
        return {
          executed: false,
          reason:
            'Hay múltiples productos activos y el cliente aún no confirmó cuál le interesa; intro_info cancelado para no asumir producto.',
        };
      }

      const mediaReadStart = performance.now();
      const { eligibleMedia, maxMediaForTurn } = await getEligibleMediaForTurn({
        productId: convProduct.id,
        customerId: customer.id,
        conversationId: conversation.id,
        aiActive: customer.aiActive,
        optOut: customer.optOut,
        within24hWindow: true,
      });
      dbReadMs += Math.round(performance.now() - mediaReadStart);

      const retryPolicy = resolveGeminiRetryPolicy({
        maxAttemptsPerModel: settings.maxAttemptsPerModel,
        maxRecoveryCycles: settings.maxRecoveryCycles,
      });
      const maxTotalTaskAttempts = retryPolicy.maxRecoveryCycles + 1;

      const aiResult = await generateIntroInfoMessage({
        product: convProduct,
        sellerName: settings.sellerName,
        customerName: customer.name,
        customerCountry: customer.country,
        productPrices: convProductPrices,
        otherProducts,
        styleGuide: settings.styleGuide,
        availableMedia: eligibleMedia,
        maxMediaForTurn,
        priceFlow: conversation.priceFlow,
        history: messages.map((m) => ({
          direction: m.direction,
          sender: m.sender,
          body: m.body,
        })),
        primaryModel: settings.primaryGeminiModel,
        fallbackModel: settings.fallbackGeminiModel,
        maxAttemptsPerModel: retryPolicy.maxAttemptsPerModel,
      });

      const geminiMs = aiResult.timings?.geminiMs ?? 0;
      const validatorMs = aiResult.timings?.validatorMs ?? 0;
      const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
      const retriesCount = aiResult.timings?.retriesCount ?? 0;

      if (aiResult.aiUnavailable || aiResult.escalatedToHuman || !aiResult.replyText) {
        recordResponseTiming({
          source: isSimulator ? 'simulator' : 'scheduler',
          taskType: 'intro_info',
          conversationId: conversation.id,
          customerLabel: customer.name || customer.phone,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
          debounceMs: 0,
          dbReadMs,
          geminiMs,
          validatorMs,
          retryWaitMs,
          whatsappSendMs: 0,
          totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
          regenerated: aiResult.regenerated,
          retriesCount,
          ok: false,
        });

        const errSummary = summarizeFirstFailedError(
          aiResult,
          settings.primaryGeminiModel,
          settings.fallbackGeminiModel,
        );
        const canRetryTask =
          aiResult.aiUnavailable &&
          errSummary.isTemporary &&
          claimed.attempts < maxTotalTaskAttempts;
        const nextDelayMs = getBackgroundRecoveryDelayMs(
          Math.max(0, claimed.attempts - 1),
          errSummary.retryAfterMs,
        );
        const nextRunIso = new Date(Date.now() + nextDelayMs).toISOString();

        await defaultRecoveryStore
          .recordScheduledTaskFailureOrRecovery({
            conversationId: conversation.id,
            customerId: customer.id,
            customerLabel: customer.name || customer.phone,
            isSimulator,
            taskType: 'intro_info',
            errorCode: errSummary.errorCode,
            errorType: errSummary.errorType,
            errorMessage: errSummary.errorMessage,
            modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
            primaryModel: settings.primaryGeminiModel,
            fallbackModel: settings.fallbackGeminiModel,
            attemptedModels: errSummary.attemptedModels,
            retryCount: Math.max(1, retriesCount),
            primaryAttemptsCount: errSummary.primaryAttempts,
            fallbackAttemptsCount: errSummary.fallbackAttempts,
            recoveryCycles: claimed.attempts,
            maxRecoveryCycles: retryPolicy.maxRecoveryCycles,
            maxAttemptsPerModel: retryPolicy.maxAttemptsPerModel,
            deliveryAttempts: 0,
            status: canRetryTask ? 'retrying' : 'failed',
            nextRetryAt: canRetryTask ? nextRunIso : null,
          })
          .catch(() => undefined);

        if (canRetryTask) {
          await markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'retry',
            attempts: claimed.attempts,
            nextRunAt: nextRunIso,
          });
        } else {
          await markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'failed',
            attempts: claimed.attempts,
          });
          await markConversationHumanAttention({
            conversationId: conversation.id,
            customerId: customer.id,
            commercialStatus: customer.commercialStatus,
            needsHuman: true,
            humanReason: `[Recuperación Gemini agotada en intro_info${errSummary.errorCode ? ` · HTTP ${errSummary.errorCode}` : ''}] ${errSummary.errorMessage}`,
          }).catch(() => undefined);
        }
        return {
          executed: false,
          reason:
            aiResult.technicalError ||
            aiResult.validatorReasons.join(' ') ||
            'No se pudo generar o validar el mensaje intro_info.',
          aiResult,
        };
      }

      if (claimed.attempts > 1 || aiResult.attemptsLog.some((a) => !a.ok)) {
        const firstFail = aiResult.attemptsLog.find((a) => !a.ok);
        const recoveredSummary = summarizeFirstFailedError(
          aiResult,
          settings.primaryGeminiModel,
          settings.fallbackGeminiModel,
        );
        await defaultRecoveryStore
          .recordScheduledTaskFailureOrRecovery({
            conversationId: conversation.id,
            customerId: customer.id,
            customerLabel: customer.name || customer.phone,
            isSimulator,
            taskType: 'intro_info',
            errorCode: firstFail?.statusCode,
            errorType: firstFail?.statusCode ? `HTTP_${firstFail.statusCode}` : 'RECOVERED',
            errorMessage: firstFail?.error || 'Recuperado automáticamente tras reintentos.',
            modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
            primaryModel: settings.primaryGeminiModel,
            fallbackModel: settings.fallbackGeminiModel,
            attemptedModels: aiResult.attemptedModels,
            retryCount: Math.max(1, retriesCount),
            primaryAttemptsCount: recoveredSummary.primaryAttempts,
            fallbackAttemptsCount: recoveredSummary.fallbackAttempts,
            recoveryCycles: claimed.attempts,
            maxRecoveryCycles: retryPolicy.maxRecoveryCycles,
            maxAttemptsPerModel: retryPolicy.maxAttemptsPerModel,
            deliveryAttempts: 1,
            status: 'recovered',
            nextRetryAt: null,
          })
          .catch(() => undefined);
      }

      const selectedMediaList = (
        aiResult.selectedMediaItems && aiResult.selectedMediaItems.length > 0
          ? aiResult.selectedMediaItems
          : aiResult.selectedMedia
            ? [aiResult.selectedMedia]
            : []
      ).slice(0, maxMediaForTurn);

      const presentationSteps =
        aiResult.presentationMessages && aiResult.presentationMessages.length > 0
          ? aiResult.presentationMessages.filter((s) => s.text.trim().length > 0)
          : null;

      if (isSimulator) {
        recordResponseTiming({
          source: 'simulator',
          taskType: 'intro_info',
          conversationId: conversation.id,
          customerLabel: customer.name || customer.phone,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
          debounceMs: 0,
          dbReadMs,
          geminiMs,
          validatorMs,
          retryWaitMs,
          whatsappSendMs: 0,
          totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs,
          regenerated: aiResult.regenerated,
          retriesCount,
          ok: true,
        });

        const baseMs = Date.now();
        let savedReply: MessageRecord | null = null;

        if (presentationSteps && presentationSteps.length > 0) {
          let remainingSlots = maxMediaForTurn;
          for (let idx = 0; idx < presentationSteps.length; idx++) {
            const step = presentationSteps[idx];
            const stepTextIso = new Date(baseMs + idx * PRESENTATION_GAP_MS).toISOString();
            const msgRec = await saveMessageAndTouchConversation({
              conversationId: conversation.id,
              customerId: customer.id,
              direction: 'saliente',
              body: step.text,
              sender: 'ia',
              status: 'intro_info',
              commercialStatus: 'en_conversacion',
              extractedCustomerCountry: idx === 0 ? aiResult.extractedCustomerCountry : undefined,
              createdAtIso: stepTextIso,
            });
            if (!savedReply) savedReply = msgRec;

            if (step.media && remainingSlots > 0) {
              remainingSlots -= 1;
              const availability = await checkPublicImageUrlAccessible(step.media.imageUrl);
              if (!availability.accessible) {
                const reason =
                  availability.reason ||
                  `La imagen "${step.media.title}" no está disponible públicamente.`;
                aiResult.mediaError = aiResult.mediaError
                  ? `${aiResult.mediaError} ${reason}`
                  : reason;
              } else {
                const imgCreatedAtIso = new Date(
                  baseMs + idx * PRESENTATION_GAP_MS + 15,
                ).toISOString();
                try {
                  await Promise.all([
                    recordMediaSend({
                      customerId: customer.id,
                      mediaId: step.media.mediaId,
                    }),
                    saveMessageAndTouchConversation({
                      conversationId: conversation.id,
                      customerId: customer.id,
                      direction: 'saliente',
                      body: step.media.purpose === 'garantia' ? '' : step.media.caption,
                      sender: 'ia',
                      status: `image:${step.media.mediaId}`,
                      commercialStatus: 'en_conversacion',
                      createdAtIso: imgCreatedAtIso,
                    }),
                  ]);
                } catch (mediaErr) {
                  aiResult.mediaError =
                    mediaErr instanceof Error
                      ? mediaErr.message
                      : 'Error registrando imagen en simulador.';
                }
              }
            }
          }
        } else {
          const textCreatedAtIso = new Date(baseMs).toISOString();
          savedReply = await saveMessageAndTouchConversation({
            conversationId: conversation.id,
            customerId: customer.id,
            direction: 'saliente',
            body: aiResult.replyText,
            sender: 'ia',
            status: 'intro_info',
            commercialStatus: 'en_conversacion',
            extractedCustomerCountry: aiResult.extractedCustomerCountry,
            createdAtIso: textCreatedAtIso,
          });

          for (let idx = 0; idx < selectedMediaList.length; idx++) {
            const mediaItem = selectedMediaList[idx];
            const imgCreatedAtIso = new Date(baseMs + (idx + 1) * 15).toISOString();
            try {
              await Promise.all([
                recordMediaSend({
                  customerId: customer.id,
                  mediaId: mediaItem.mediaId,
                }),
                saveMessageAndTouchConversation({
                  conversationId: conversation.id,
                  customerId: customer.id,
                  direction: 'saliente',
                  body: mediaItem.purpose === 'garantia' ? '' : mediaItem.caption,
                  sender: 'ia',
                  status: `image:${mediaItem.mediaId}`,
                  commercialStatus: 'en_conversacion',
                  createdAtIso: imgCreatedAtIso,
                }),
              ]);
            } catch (mediaErr) {
              aiResult.mediaError =
                mediaErr instanceof Error
                  ? mediaErr.message
                  : 'Error registrando imagen en simulador.';
            }
          }
        }

        if (aiResult.mediaError) {
          await recordConversationMediaError({
            customerId: customer.id,
            errorText: aiResult.mediaError,
          });
        }

        await markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'completed',
          attempts: claimed.attempts,
        });

        return {
          executed: true,
          reason: 'Presentación intro_info en 3 mensajes generada y guardada en el simulador.',
          aiResult,
          savedReply,
        };
      }

      if (presentationSteps && presentationSteps.length > 0) {
        const waStart = performance.now();
        let remainingSlots = maxMediaForTurn;
        const stepOutcomes: Array<{
          text: string;
          textRes: Awaited<ReturnType<typeof provider.sendTextMessage>>;
          media?: (typeof presentationSteps)[number]['media'];
          mediaRes?: Awaited<ReturnType<typeof provider.sendImageMessage>>;
          sentAtIso: string;
          mediaSentAtIso?: string;
        }> = [];

        for (let idx = 0; idx < presentationSteps.length; idx++) {
          const step = presentationSteps[idx];
          const textRes = await provider.sendTextMessage(customer.phone, step.text);
          const sentAtIso = new Date().toISOString();
          let mediaRes: Awaited<ReturnType<typeof provider.sendImageMessage>> | undefined;
          let mediaSentAtIso: string | undefined;

          if (!textRes.sent) {
            stepOutcomes.push({ text: step.text, textRes, sentAtIso });
            break;
          }

          if (step.media && remainingSlots > 0) {
            remainingSlots -= 1;
            const availability = await checkPublicImageUrlAccessible(step.media.imageUrl);
            if (!availability.accessible) {
              mediaRes = {
                sent: false,
                error:
                  availability.reason ||
                  `La imagen "${step.media.title}" no está disponible públicamente.`,
              };
              mediaSentAtIso = new Date().toISOString();
            } else {
              mediaRes = await provider.sendImageMessage(
                customer.phone,
                step.media.imageUrl,
                step.media.purpose === 'garantia' ? '' : step.media.caption,
              );
              mediaSentAtIso = new Date().toISOString();
            }
          }

          stepOutcomes.push({
            text: step.text,
            textRes,
            media: step.media || undefined,
            mediaRes,
            sentAtIso,
            mediaSentAtIso,
          });

          if (idx < presentationSteps.length - 1) {
            await sleepMs(PRESENTATION_GAP_MS);
          }
        }

        const whatsappSendMs = Math.round(performance.now() - waStart);
        const failedStepIdx = stepOutcomes.findIndex((item) => !item.textRes.sent);
        const anySentCount = stepOutcomes.filter((item) => item.textRes.sent).length;
        const allStepsOk = failedStepIdx === -1 && anySentCount === presentationSteps.length;

        d.recordResponseTiming({
          source: 'scheduler',
          taskType: 'intro_info',
          conversationId: conversation.id,
          customerLabel: customer.name || customer.phone,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
          debounceMs: 0,
          dbReadMs,
          geminiMs,
          validatorMs,
          retryWaitMs,
          whatsappSendMs,
          totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs + whatsappSendMs,
          regenerated: aiResult.regenerated,
          retriesCount,
          ok: allStepsOk,
        });

        if (anySentCount === 0) {
          if (claimed.attempts < MAX_TOTAL_ATTEMPTS) {
            await d.markScheduledTaskFinalStatus({
              taskId: claimed.id,
              outcome: 'retry',
              attempts: claimed.attempts,
              nextRunAt: new Date(Date.now() + 30_000).toISOString(),
            });
          } else {
            await d.markScheduledTaskFinalStatus({
              taskId: claimed.id,
              outcome: 'failed',
              attempts: claimed.attempts,
            });
          }
          return {
            executed: false,
            reason:
              stepOutcomes[0]?.textRes.error || 'Error enviando intro_info por WhatsApp.',
            aiResult,
          };
        }

        const isPartialIntroFailure = !allStepsOk;
        const partialIntroError = isPartialIntroFailure
          ? `[Envío parcial intro_info] Falló paso ${failedStepIdx + 1}/${presentationSteps.length}: ${stepOutcomes[failedStepIdx]?.textRes.error || 'Error enviando mensaje por WhatsApp.'}`
          : '';

        let savedReply: MessageRecord | null = null;
        const mediaErrors: string[] = [];

        for (let idx = 0; idx < stepOutcomes.length; idx++) {
          const item = stepOutcomes[idx];
          if (item.textRes.sent) {
            const msgRec = await d.saveMessageAndTouchConversation({
              conversationId: conversation.id,
              customerId: customer.id,
              direction: 'saliente',
              body: item.text,
              waMessageId: item.textRes.messageId,
              sender: 'ia',
              status: isPartialIntroFailure ? 'sent' : 'intro_info',
              commercialStatus: 'en_conversacion',
              needsHuman: isPartialIntroFailure ? true : undefined,
              humanReason: isPartialIntroFailure ? partialIntroError : undefined,
              extractedCustomerCountry: idx === 0 ? aiResult.extractedCustomerCountry : undefined,
              presentationIncomplete: isPartialIntroFailure ? true : false,
              createdAtIso: item.sentAtIso,
            });
            if (!savedReply) savedReply = msgRec;
          }
          if (item.media && item.mediaRes) {
            if (item.mediaRes.sent) {
              await Promise.all([
                d.recordMediaSend({
                  customerId: customer.id,
                  mediaId: item.media.mediaId,
                }),
                d.saveMessageAndTouchConversation({
                  conversationId: conversation.id,
                  customerId: customer.id,
                  direction: 'saliente',
                  body: item.media.purpose === 'garantia' ? '' : item.media.caption,
                  waMessageId: item.mediaRes.messageId,
                  sender: 'ia',
                  status: `image:${item.media.mediaId}`,
                  commercialStatus: 'en_conversacion',
                  presentationIncomplete: isPartialIntroFailure ? true : false,
                  createdAtIso: item.mediaSentAtIso || new Date().toISOString(),
                }),
              ]);
            } else {
              mediaErrors.push(
                item.mediaRes.error ||
                  `No se pudo enviar la imagen "${item.media.title}" en intro_info.`,
              );
            }
          }
        }

        if (isPartialIntroFailure) {
          console.error(`[Scheduler intro_info] Envío parcial en ${conversation.id}: ${partialIntroError}`);
          await Promise.all([
            d.markScheduledTaskFinalStatus({
              taskId: claimed.id,
              outcome: 'failed',
              attempts: claimed.attempts,
            }),
            d.markConversationHumanAttention({
              conversationId: conversation.id,
              customerId: customer.id,
              commercialStatus: customer.commercialStatus,
              needsHuman: true,
              humanReason: partialIntroError,
            }),
          ]);
          return {
            executed: false,
            reason: partialIntroError,
            aiResult,
            savedReply,
          };
        }

        const postTasks: Array<Promise<unknown>> = [
          d.markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'completed',
            attempts: claimed.attempts,
          }),
        ];
        if (mediaErrors.length > 0) {
          postTasks.push(
            d.recordConversationMediaError({
              customerId: customer.id,
              errorText: mediaErrors.join(' '),
            }),
          );
        } else if (aiResult.mediaError) {
          postTasks.push(
            d.recordConversationMediaError({
              customerId: customer.id,
              errorText: aiResult.mediaError,
            }),
          );
        }
        await Promise.all(postTasks);

        return {
          executed: true,
          reason: 'Presentación intro_info en 3 mensajes enviada por WhatsApp.',
          aiResult,
          savedReply,
        };
      }

      const waStart = performance.now();
      const sendRes = await provider.sendTextMessage(customer.phone, aiResult.replyText);
      const imageSendOutcomes: Array<{
        media: (typeof selectedMediaList)[number];
        res: Awaited<ReturnType<typeof provider.sendImageMessage>>;
      }> = [];
      if (sendRes.sent && selectedMediaList.length > 0) {
        for (const mediaItem of selectedMediaList) {
          const availability = await checkPublicImageUrlAccessible(mediaItem.imageUrl);
          if (!availability.accessible) {
            imageSendOutcomes.push({
              media: mediaItem,
              res: {
                sent: false,
                error:
                  availability.reason ||
                  `La imagen "${mediaItem.title}" no está disponible públicamente.`,
              },
            });
            continue;
          }
          const imgRes = await provider.sendImageMessage(
            customer.phone,
            mediaItem.imageUrl,
            mediaItem.purpose === 'garantia' ? '' : mediaItem.caption,
          );
          imageSendOutcomes.push({ media: mediaItem, res: imgRes });
        }
      }
      const whatsappSendMs = Math.round(performance.now() - waStart);

      recordResponseTiming({
        source: 'scheduler',
        taskType: 'intro_info',
        conversationId: conversation.id,
        customerLabel: customer.name || customer.phone,
        modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
        ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
        debounceMs: 0,
        dbReadMs,
        geminiMs,
        validatorMs,
        retryWaitMs,
        whatsappSendMs,
        totalMs: dbReadMs + geminiMs + validatorMs + retryWaitMs + whatsappSendMs,
        regenerated: aiResult.regenerated,
        retriesCount,
        ok: sendRes.sent,
      });

      if (!sendRes.sent) {
        if (claimed.attempts < MAX_TOTAL_ATTEMPTS) {
          await markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'retry',
            attempts: claimed.attempts,
            nextRunAt: new Date(Date.now() + 30_000).toISOString(),
          });
        } else {
          await markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'failed',
            attempts: claimed.attempts,
          });
        }
        return {
          executed: false,
          reason: sendRes.error || 'Error enviando intro_info por WhatsApp.',
          aiResult,
        };
      }

      const baseMs = Date.now();
      const textCreatedAtIso = new Date(baseMs).toISOString();

      const savedReply = await saveMessageAndTouchConversation({
        conversationId: conversation.id,
        customerId: customer.id,
        direction: 'saliente',
        body: aiResult.replyText,
        waMessageId: sendRes.messageId,
        sender: 'ia',
        status: 'intro_info',
        commercialStatus: 'en_conversacion',
        extractedCustomerCountry: aiResult.extractedCustomerCountry,
        createdAtIso: textCreatedAtIso,
      });

      const postTasks: Array<Promise<unknown>> = [
        markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'completed',
          attempts: claimed.attempts,
        }),
      ];

      const mediaErrors: string[] = [];
      for (let idx = 0; idx < imageSendOutcomes.length; idx++) {
        const { media, res } = imageSendOutcomes[idx];
        if (res.sent) {
          const imgCreatedAtIso = new Date(baseMs + (idx + 1) * 15).toISOString();
          postTasks.push(
            recordMediaSend({
              customerId: customer.id,
              mediaId: media.mediaId,
            }),
            saveMessageAndTouchConversation({
              conversationId: conversation.id,
              customerId: customer.id,
              direction: 'saliente',
              body: media.purpose === 'garantia' ? '' : media.caption,
              waMessageId: res.messageId,
              sender: 'ia',
              status: `image:${media.mediaId}`,
              commercialStatus: 'en_conversacion',
              createdAtIso: imgCreatedAtIso,
            }),
          );
        } else {
          mediaErrors.push(
            res.error || `No se pudo enviar la imagen "${media.title}" en intro_info.`,
          );
        }
      }

      if (mediaErrors.length > 0) {
        postTasks.push(
          recordConversationMediaError({
            customerId: customer.id,
            errorText: mediaErrors.join(' '),
          }),
        );
      } else if (aiResult.mediaError) {
        postTasks.push(
          recordConversationMediaError({
            customerId: customer.id,
            errorText: aiResult.mediaError,
          }),
        );
      }

      await Promise.all(postTasks);

      return {
        executed: true,
        reason: 'Mensaje intro_info enviado por WhatsApp.',
        aiResult,
        savedReply,
      };
    }

    // Branch B: followup_1 / followup_2
    const followupType = claimed.taskType;

    if (
      !customer.aiActive ||
      customer.optOut ||
      customer.commercialStatus === 'compra_confirmada' ||
      customer.commercialStatus === 'compra_reportada' ||
      customer.commercialStatus === 'no_interesado'
    ) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Seguimiento cancelado por ai_active=false, opt_out=true o estado terminal.',
      };
    }

    // Ensure there is NO unanswered inbound customer message before executing followup
    const pendingInboundTurn = extractPendingInboundTurn(messages);
    if (pendingInboundTurn.hasPendingInbound) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Seguimiento cancelado porque existe un mensaje entrante pendiente sin responder.',
      };
    }

    // Ensure there is NO active job in ai_recovery_queue for this conversation
    const recoveryJobs = await d.recoveryStore.listRecoveryJobs().catch(() => []);
    const hasActiveRecoveryJob = recoveryJobs.some(
      (j) =>
        j.conversationId === conversation.id &&
        (j.status === 'pending' ||
          j.status === 'processing' ||
          (j.status as string) === 'retrying'),
    );
    if (hasActiveRecoveryJob) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason:
          'Seguimiento cancelado porque existe un trabajo pendiente o en recuperación en ai_recovery_queue.',
      };
    }

    // Ensure customer has NOT replied since this follow-up was scheduled
    if (Number.isFinite(runAtMs) && lastInboundMs > runAtMs) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'El cliente ya respondió después de programarse el seguimiento.',
      };
    }

    // Ensure NO recent human intervention after last inbound customer message
    const hasRecentHumanIntervention = messages.some((m) => {
      if (m.sender !== 'humano') return false;
      const msgMs = m.createdAt ? new Date(m.createdAt).getTime() : 0;
      return msgMs >= lastInboundMs;
    });

    if (hasRecentHumanIntervention) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Seguimiento cancelado por intervención reciente de un asesor humano.',
      };
    }

    // Enforce max followups per silence period and no duplicate followups
    const followupsInCurrentSilence = messages.filter((m) => {
      if (m.direction !== 'saliente') return false;
      if (
        m.status !== 'followup_1' &&
        m.status !== 'followup_2' &&
        m.status !== 'followup_3' &&
        m.status !== 'followup_4'
      ) return false;
      const msgMs = m.createdAt ? new Date(m.createdAt).getTime() : 0;
      return msgMs >= lastInboundMs;
    });

    const maxAllowed = Math.min(4, Math.max(0, Math.round(settings.maxFollowups)));
    const followupOrder: Record<string, number> = {
      followup_1: 1,
      followup_2: 2,
      followup_3: 3,
      followup_4: 4,
    };
    const currentFollowupIndex = followupOrder[followupType] ?? 99;

    if (
      maxAllowed <= 0 ||
      followupsInCurrentSilence.length >= maxAllowed ||
      followupsInCurrentSilence.some((m) => m.status === followupType) ||
      currentFollowupIndex > maxAllowed
    ) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'cancelled',
        attempts: claimed.attempts,
      });
      return {
        executed: false,
        reason: 'Límite de seguimientos por silencio alcanzado o seguimiento duplicado.',
      };
    }

    // Quiet hours guard at execution time (skipped only when manually testing in Simulator)
    if (!options?.ignoreQuietHoursCheck) {
      const quietConfig: QuietHoursConfig = {
        start: settings.quietHoursStart,
        end: settings.quietHoursEnd,
        timeZone: settings.quietHoursTimezone,
      };

      if (isTimeInQuietHours(nowMs, quietConfig)) {
        const nextAllowedMs = getNextAllowedTimeAfterQuietHours({
          nowMs,
          windowEndMs: isSimulator
            ? nowMs + 7 * 24 * 60 * 60 * 1000
            : lastInboundMs + maxFollowupWindowMs,
          config: quietConfig,
        });

        if (nextAllowedMs !== null) {
          await d.markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'retry',
            attempts: Math.max(0, claimed.attempts - 1),
            nextRunAt: new Date(nextAllowedMs).toISOString(),
          });
          return {
            executed: false,
            reason: `Horario tranquilo (${quietConfig.start}–${quietConfig.end} ${quietConfig.timeZone}): seguimiento reprogramado para ${new Date(nextAllowedMs).toISOString()}.`,
          };
        }

        await d.markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'cancelled',
          attempts: claimed.attempts,
        });
        return {
          executed: false,
          reason:
            'Horario tranquilo activo y la ventana de 24 horas expira antes del próximo horario permitido.',
        };
      }
    }

    const retryPolicy = resolveGeminiRetryPolicy({
      maxAttemptsPerModel: settings.maxAttemptsPerModel,
      maxRecoveryCycles: settings.maxRecoveryCycles,
    });
    const maxTotalTaskAttempts = retryPolicy.maxRecoveryCycles + 1;

    const aiResult = await d.generateFollowupMessage({
      followupType,
      product: convProduct,
      history: messages.map((m) => ({
        direction: m.direction,
        sender: m.sender,
        body: m.body,
      })),
      customerName: customer.name,
      customerCity: customer.city,
      customerCountry: customer.country,
      productPrices: convProductPrices,
      otherProducts,
      sellerName: settings.sellerName,
      styleGuide: settings.styleGuide,
      linkAlreadySent: conversation.linkSent,
      currentStatus: customer.commercialStatus,
      customerMemory,
      primaryModel: settings.primaryGeminiModel,
      fallbackModel: settings.fallbackGeminiModel,
      maxAttemptsPerModel: retryPolicy.maxAttemptsPerModel,
    });

    const fGeminiMs = aiResult.timings?.geminiMs ?? 0;
    const fValidatorMs = aiResult.timings?.validatorMs ?? 0;
    const fRetryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
    const fRetriesCount = aiResult.timings?.retriesCount ?? 0;

    if (aiResult.aiUnavailable || aiResult.escalatedToHuman || !aiResult.replyText) {
      d.recordResponseTiming({
        source: isSimulator ? 'simulator' : 'scheduler',
        taskType: followupType,
        conversationId: conversation.id,
        customerLabel: customer.name || customer.phone,
        modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
        ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
        debounceMs: 0,
        dbReadMs,
        geminiMs: fGeminiMs,
        validatorMs: fValidatorMs,
        retryWaitMs: fRetryWaitMs,
        whatsappSendMs: 0,
        totalMs: dbReadMs + fGeminiMs + fValidatorMs + fRetryWaitMs,
        regenerated: aiResult.regenerated,
        retriesCount: fRetriesCount,
        ok: false,
      });

      const errSummary = summarizeFirstFailedError(
        aiResult,
        settings.primaryGeminiModel,
        settings.fallbackGeminiModel,
      );
      const canRetryTask =
        aiResult.aiUnavailable &&
        errSummary.isTemporary &&
        claimed.attempts < maxTotalTaskAttempts;
      const nextDelayMs = getBackgroundRecoveryDelayMs(
        Math.max(0, claimed.attempts - 1),
        errSummary.retryAfterMs,
      );
      const nextRunIso = new Date(Date.now() + nextDelayMs).toISOString();

      await d.recoveryStore
        .recordScheduledTaskFailureOrRecovery({
          conversationId: conversation.id,
          customerId: customer.id,
          customerLabel: customer.name || customer.phone,
          isSimulator,
          taskType: followupType,
          errorCode: errSummary.errorCode,
          errorType: errSummary.errorType,
          errorMessage: errSummary.errorMessage,
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          primaryModel: settings.primaryGeminiModel,
          fallbackModel: settings.fallbackGeminiModel,
          attemptedModels: errSummary.attemptedModels,
          retryCount: Math.max(1, fRetriesCount),
          primaryAttemptsCount: errSummary.primaryAttempts,
          fallbackAttemptsCount: errSummary.fallbackAttempts,
          recoveryCycles: claimed.attempts,
          maxRecoveryCycles: retryPolicy.maxRecoveryCycles,
          maxAttemptsPerModel: retryPolicy.maxAttemptsPerModel,
          deliveryAttempts: 0,
          status: canRetryTask ? 'retrying' : 'failed',
          nextRetryAt: canRetryTask ? nextRunIso : null,
        })
        .catch(() => undefined);

      if (canRetryTask) {
        await d.markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'retry',
          attempts: claimed.attempts,
          nextRunAt: nextRunIso,
        });
      } else {
        await d.markScheduledTaskFinalStatus({
          taskId: claimed.id,
          outcome: 'failed',
          attempts: claimed.attempts,
        });
        await d.markConversationHumanAttention({
          conversationId: conversation.id,
          customerId: customer.id,
          commercialStatus: customer.commercialStatus,
          needsHuman: true,
          humanReason: `[Recuperación Gemini agotada en ${followupType}${errSummary.errorCode ? ` · HTTP ${errSummary.errorCode}` : ''}] ${errSummary.errorMessage}`,
        }).catch(() => undefined);
      }
      return {
        executed: false,
        reason:
          aiResult.technicalError ||
          aiResult.validatorReasons.join(' ') ||
          `No se pudo generar o validar el mensaje ${followupType}.`,
        aiResult,
      };
    }

    if (claimed.attempts > 1 || (aiResult.attemptsLog || []).some((a) => !a.ok)) {
      const firstFail = (aiResult.attemptsLog || []).find((a) => !a.ok);
      const recoveredSummary = summarizeFirstFailedError(
        aiResult,
        settings.primaryGeminiModel,
        settings.fallbackGeminiModel,
      );
      await d.recoveryStore
        .recordScheduledTaskFailureOrRecovery({
          conversationId: conversation.id,
          customerId: customer.id,
          customerLabel: customer.name || customer.phone,
          isSimulator,
          taskType: followupType,
          errorCode: firstFail?.statusCode,
          errorType: firstFail?.statusCode ? `HTTP_${firstFail.statusCode}` : 'RECOVERED',
          errorMessage: firstFail?.error || 'Recuperado automáticamente tras reintentos.',
          modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
          primaryModel: settings.primaryGeminiModel,
          fallbackModel: settings.fallbackGeminiModel,
          attemptedModels: aiResult.attemptedModels,
          retryCount: Math.max(1, fRetriesCount),
          primaryAttemptsCount: recoveredSummary.primaryAttempts,
          fallbackAttemptsCount: recoveredSummary.fallbackAttempts,
          recoveryCycles: claimed.attempts,
          maxRecoveryCycles: retryPolicy.maxRecoveryCycles,
          maxAttemptsPerModel: retryPolicy.maxAttemptsPerModel,
          deliveryAttempts: 1,
          status: 'recovered',
          nextRetryAt: null,
        })
        .catch(() => undefined);
    }

    let savedReply: MessageRecord;
    if (isSimulator) {
      d.recordResponseTiming({
        source: 'simulator',
        taskType: followupType,
        conversationId: conversation.id,
        customerLabel: customer.name || customer.phone,
        modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
        ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
        debounceMs: 0,
        dbReadMs,
        geminiMs: fGeminiMs,
        validatorMs: fValidatorMs,
        retryWaitMs: fRetryWaitMs,
        whatsappSendMs: 0,
        totalMs: dbReadMs + fGeminiMs + fValidatorMs + fRetryWaitMs,
        regenerated: aiResult.regenerated,
        retriesCount: fRetriesCount,
        ok: true,
      });

      savedReply = await d.saveMessageAndTouchConversation({
        conversationId: conversation.id,
        customerId: customer.id,
        direction: 'saliente',
        body: aiResult.replyText,
        sender: 'ia',
        status: followupType,
        commercialStatus: customer.commercialStatus,
      });
    } else {
      const waStart = performance.now();
      const sendRes = await provider.sendTextMessage(customer.phone, aiResult.replyText);
      const whatsappSendMs = Math.round(performance.now() - waStart);

      d.recordResponseTiming({
        source: 'scheduler',
        taskType: followupType,
        conversationId: conversation.id,
        customerLabel: customer.name || customer.phone,
        modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
        ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
        debounceMs: 0,
        dbReadMs,
        geminiMs: fGeminiMs,
        validatorMs: fValidatorMs,
        retryWaitMs: fRetryWaitMs,
        whatsappSendMs,
        totalMs: dbReadMs + fGeminiMs + fValidatorMs + fRetryWaitMs + whatsappSendMs,
        regenerated: aiResult.regenerated,
        retriesCount: fRetriesCount,
        ok: sendRes.sent,
      });

      if (!sendRes.sent) {
        if (claimed.attempts < MAX_TOTAL_ATTEMPTS) {
          await d.markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'retry',
            attempts: claimed.attempts,
            nextRunAt: new Date(Date.now() + 30_000).toISOString(),
          });
        } else {
          await d.markScheduledTaskFinalStatus({
            taskId: claimed.id,
            outcome: 'failed',
            attempts: claimed.attempts,
          });
        }
        return {
          executed: false,
          reason: sendRes.error || `Error enviando ${followupType} por WhatsApp.`,
          aiResult,
        };
      }

      savedReply = await d.saveMessageAndTouchConversation({
        conversationId: conversation.id,
        customerId: customer.id,
        direction: 'saliente',
        body: aiResult.replyText,
        waMessageId: sendRes.messageId,
        sender: 'ia',
        status: followupType,
        commercialStatus: customer.commercialStatus,
      });
    }

    await d.markScheduledTaskFinalStatus({
      taskId: claimed.id,
      outcome: 'completed',
      attempts: claimed.attempts,
    });

    // When all follow-ups are exhausted without response, mark seguimiento_pendiente and move lifecycle to Inactiva cleanly
    const hasMoreFollowups = await d.hasPendingFollowupsForCustomer(
      customer.id,
      isSimulator ? conversation.id : undefined,
    );
    if (!hasMoreFollowups) {
      await d.markCustomerCommercialStatus(customer.id, 'seguimiento_pendiente');
      await d.closeConversationTemporarily(conversation.id, {
        preserveCommercialStatus: true,
      }).catch(() => undefined);
    }

    return {
      executed: true,
      reason: isSimulator
        ? `Seguimiento ${followupType} generado y guardado en el simulador.`
        : `Seguimiento ${followupType} enviado por WhatsApp.`,
      aiResult,
      savedReply,
    };
  } catch (err) {
    console.error('Error ejecutando tarea programada:', err);
    if (claimed.attempts < MAX_TOTAL_ATTEMPTS) {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'retry',
        attempts: claimed.attempts,
        nextRunAt: new Date(Date.now() + 30_000).toISOString(),
      }).catch(() => undefined);
    } else {
      await d.markScheduledTaskFinalStatus({
        taskId: claimed.id,
        outcome: 'failed',
        attempts: claimed.attempts,
      }).catch(() => undefined);
    }
    return {
      executed: false,
      reason: err instanceof Error ? err.message : 'Error interno ejecutando tarea programada.',
    };
  }
}

let inFlightScheduledTickPromise: Promise<number> | null = null;

export async function processDueScheduledTasks(provider: WhatsAppProvider): Promise<number> {
  if (!isSupabaseConfigured()) {
    return 0;
  }
  if (inFlightScheduledTickPromise) {
    return inFlightScheduledTickPromise;
  }

  inFlightScheduledTickPromise = (async (): Promise<number> => {
    const dueTasks = await getDuePendingTasks(20);
    let executedCount = 0;

    for (const task of dueTasks) {
      const res = await processSingleScheduledTask(task, provider);
      if (res.executed) {
        executedCount++;
      }
    }

    const recoveredCount = await processDueAiRecoveryJobs(provider).catch((err) => {
      if (!(err instanceof DatabasePendingConfigError)) {
        console.error('Error procesando cola de recuperación silenciosa de Gemini:', err);
      }
      return 0;
    });

    return executedCount + recoveredCount;
  })().finally(() => {
    inFlightScheduledTickPromise = null;
  });

  return inFlightScheduledTickPromise;
}

let workerTimer: ReturnType<typeof setInterval> | null = null;
let isTickRunning = false;

export function startScheduledTasksWorker(provider: WhatsAppProvider): void {
  if (workerTimer) return;

  const runTick = async () => {
    if (isTickRunning) return;
    isTickRunning = true;
    try {
      await processDueScheduledTasks(provider);
    } catch (err) {
      if (err instanceof DatabasePendingConfigError) {
        // Silenciar hasta que Supabase y sus permisos estén configurados
      } else {
        console.error('Error en worker de scheduled_tasks:', err);
      }
    } finally {
      isTickRunning = false;
    }
  };

  void (async () => {
    try {
      await reconcileOrphanedSimulatorInboundOnBoot(provider).catch((err) => {
        if (!(err instanceof DatabasePendingConfigError)) {
          console.error('Error reconciliando simulador al iniciar:', err);
        }
      });
      await runTick();
    } catch {
      // ignore initial boot tick errors
    }
  })();

  workerTimer = setInterval(() => {
    void runTick();
  }, POLL_INTERVAL_MS);
}
