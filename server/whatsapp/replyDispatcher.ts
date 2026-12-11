import type {
  AISalesTurnResult,
  ConversationRecord,
  CtaEnrollmentPayload,
  MessageRecord,
  PlatformSettings,
  SelectedMediaOutput,
} from '../../shared/types.ts';
import { buildResponseTimingAttemptMeta } from '../ai/geminiRecovery.ts';
import {
  checkPublicImageUrlAccessible,
  type PublicImageCheckFn,
} from '../ai/mediaAvailability.ts';
import {
  cancelAllPendingTasksForCustomer,
  getRecentMessages,
  markConversationHumanAttention,
  recordConversationMediaError,
  recordMediaSend,
  recordResponseTiming,
  saveMessageAndTouchConversation,
  scheduleFollowupTasksForCustomer,
} from '../db/repository.ts';
import type { WhatsAppProvider } from './provider.ts';

const PRESENTATION_GAP_MS = 1500;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeStepBody(raw: string): string {
  return (raw || '').replace(/\s+/g, ' ').trim();
}

export interface ReplyDispatcherDeps {
  getRecentMessages: typeof getRecentMessages;
  saveMessageAndTouchConversation: typeof saveMessageAndTouchConversation;
  markConversationHumanAttention: typeof markConversationHumanAttention;
  recordConversationMediaError: typeof recordConversationMediaError;
  recordMediaSend: typeof recordMediaSend;
  recordResponseTiming: typeof recordResponseTiming;
  scheduleFollowupTasksForCustomer: typeof scheduleFollowupTasksForCustomer;
  cancelAllPendingTasksForCustomer: typeof cancelAllPendingTasksForCustomer;
  presentationGapMs?: number;
}

const DEFAULT_REPLY_DISPATCHER_DEPS: ReplyDispatcherDeps = {
  getRecentMessages,
  saveMessageAndTouchConversation,
  markConversationHumanAttention,
  recordConversationMediaError,
  recordMediaSend,
  recordResponseTiming,
  scheduleFollowupTasksForCustomer,
  cancelAllPendingTasksForCustomer,
};

export interface CtaEnrollmentSendOutcome {
  sent: boolean;
  messageId?: string;
  persistedStatus: string;
  persistedBody: string;
  error?: string;
  usedFallback?: 'image_url' | 'text_url';
}

export async function sendCtaEnrollmentWithFallback(
  provider: WhatsAppProvider,
  to: string,
  cta: CtaEnrollmentPayload,
): Promise<CtaEnrollmentSendOutcome> {
  const ctaRes = await provider.sendCtaUrlMessage({
    to,
    bodyText: cta.bodyText,
    buttonDisplayText: cta.buttonDisplayText,
    buttonUrl: cta.buttonUrl,
    headerImageUrl: cta.headerImageUrl,
    footerText: cta.footerText,
  });
  if (ctaRes.sent) {
    return {
      sent: true,
      messageId: ctaRes.messageId,
      persistedStatus: cta.headerMediaId ? `cta_url:${cta.headerMediaId}` : 'cta_url',
      persistedBody: cta.bodyText,
    };
  }

  console.warn(
    `[WhatsApp CTA_URL Fallback] No se pudo enviar cta_url (${ctaRes.error || 'error'}). Se usa Plan B con enlace en texto.`,
  );

  const fallbackBody = cta.bodyText.includes(cta.buttonUrl)
    ? cta.bodyText.trim()
    : `${cta.bodyText.trim()}\n\n${cta.buttonUrl}`;

  if (cta.headerImageUrl) {
    const imgFallbackRes = await provider.sendImageMessage(to, cta.headerImageUrl, fallbackBody);
    if (imgFallbackRes.sent) {
      return {
        sent: true,
        messageId: imgFallbackRes.messageId,
        persistedBody: fallbackBody,
        persistedStatus: cta.headerMediaId
          ? `cta_url_fallback:${cta.headerMediaId}`
          : 'cta_url_fallback',
        usedFallback: 'image_url',
      };
    }
  }

  const textFallbackRes = await provider.sendTextMessage(to, fallbackBody);
  if (textFallbackRes.sent) {
    return {
      sent: true,
      messageId: textFallbackRes.messageId,
      persistedBody: fallbackBody,
      persistedStatus: 'sent',
      usedFallback: 'text_url',
    };
  }

  return {
    sent: false,
    persistedStatus: 'cta_url_failed',
    persistedBody: fallbackBody,
    error: textFallbackRes.error || ctaRes.error || 'No se pudo enviar el enlace de inscripción.',
  };
}

export interface DispatchWhatsAppReplyResult {
  sent: boolean;
  savedReply: MessageRecord | null;
  error?: string;
  partialFailure?: boolean;
  failedStepIndex?: number;
  sentStepsCount?: number;
}

export async function dispatchAndPersistWhatsAppReply(params: {
  provider: WhatsAppProvider;
  conv: ConversationRecord;
  aiResult: AISalesTurnResult;
  settings: PlatformSettings;
  within24hWindow: boolean;
  maxMediaForTurn: number;
  lastCustomerMessageAtIso?: string;
  debounceMs: number;
  dbReadMs: number;
  productId?: string | null;
  productConfirmed?: boolean;
  checkImageUrl?: PublicImageCheckFn;
  existingMessages?: MessageRecord[];
  deps?: Partial<ReplyDispatcherDeps>;
}): Promise<DispatchWhatsAppReplyResult> {
  const {
    provider,
    conv,
    aiResult,
    settings,
    within24hWindow,
    maxMediaForTurn,
    lastCustomerMessageAtIso,
    debounceMs,
    dbReadMs,
    productId,
    productConfirmed,
    checkImageUrl,
    existingMessages,
    deps,
  } = params;
  const d: ReplyDispatcherDeps = {
    ...DEFAULT_REPLY_DISPATCHER_DEPS,
    ...(deps || {}),
  };
  const verifyImageUrl: PublicImageCheckFn = checkImageUrl || checkPublicImageUrlAccessible;
  const stepGapMs = d.presentationGapMs ?? PRESENTATION_GAP_MS;

  const hasNonEmptyPresentation = Boolean(
    aiResult.presentationMessages?.some((s) => s.text.trim().length > 0),
  );
  const hasNonEmptyCta = Boolean(
    aiResult.ctaEnrollment && aiResult.ctaEnrollment.bodyText.trim().length > 0,
  );
  const hasNonEmptyText = Boolean((aiResult.replyText || '').trim());

  if (aiResult.aiUnavailable || (!hasNonEmptyText && !hasNonEmptyPresentation && !hasNonEmptyCta)) {
    return {
      sent: false,
      savedReply: null,
      error: 'Respuesta vacía o Gemini no disponible; envío omitido para proteger al cliente.',
    };
  }

  const phone = conv.phone;
  const geminiMs = aiResult.timings?.geminiMs ?? 0;
  const validatorMs = aiResult.timings?.validatorMs ?? 0;
  const retryWaitMs = aiResult.timings?.retryWaitMs ?? 0;
  const retriesCount = aiResult.timings?.retriesCount ?? 0;
  const nextLinkSent = aiResult.linkIncluded ? true : conv.linkSent ? undefined : false;

  if (aiResult.ctaEnrollment && !aiResult.optOutDetected) {
    const cta = aiResult.ctaEnrollment;
    const waStart = performance.now();
    const ctaOutcome = await sendCtaEnrollmentWithFallback(provider, phone, cta);
    const whatsappSendMs = Math.round(performance.now() - waStart);

    d.recordResponseTiming({
      source: 'whatsapp',
      taskType: 'normal',
      conversationId: conv.id,
      customerLabel: conv.customerName || phone,
      modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
      ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
      debounceMs,
      dbReadMs,
      geminiMs,
      validatorMs,
      retryWaitMs,
      whatsappSendMs,
      totalMs: debounceMs + dbReadMs + geminiMs + validatorMs + retryWaitMs + whatsappSendMs,
      regenerated: aiResult.regenerated,
      retriesCount,
      ok: ctaOutcome.sent,
    });

    if (!ctaOutcome.sent) {
      await d.markConversationHumanAttention({
        conversationId: conv.id,
        customerId: conv.customerId,
        commercialStatus: conv.commercialStatus,
        needsHuman: true,
        humanReason:
          ctaOutcome.error || 'No se pudo enviar el enlace de inscripción por WhatsApp.',
      });
      return { sent: false, savedReply: null, error: ctaOutcome.error };
    }

    const postSendWrites: Array<Promise<unknown>> = [
      d.saveMessageAndTouchConversation({
        conversationId: conv.id,
        customerId: conv.customerId,
        direction: 'saliente',
        body: ctaOutcome.persistedBody,
        waMessageId: ctaOutcome.messageId,
        sender: 'ia',
        status: ctaOutcome.persistedStatus,
        commercialStatus: 'enlace_enviado',
        linkSent: true,
        optOut: false,
        aiActive: conv.aiActive,
        needsHuman: aiResult.needsHumanReview,
        humanReason: aiResult.needsHumanReview ? 'Solicitó atención humana o confirmación.' : '',
        productId,
        productConfirmed,
        extractedCustomerName: aiResult.extractedCustomerName,
        extractedCustomerCity: aiResult.extractedCustomerCity,
        extractedCustomerCountry: aiResult.extractedCustomerCountry,
        createdAtIso: new Date().toISOString(),
      }),
    ];

    if (conv.aiActive) {
      postSendWrites.push(
        d.scheduleFollowupTasksForCustomer({
          customerId: conv.customerId,
          conversationId: conv.id,
          lastCustomerMessageAtIso: lastCustomerMessageAtIso || conv.lastCustomerMessageAt,
          settings,
          isSimulator: false,
        }),
      );
    }

    const [savedReply] = await Promise.all(postSendWrites);
    return { sent: true, savedReply: savedReply as MessageRecord };
  }

  if (
    aiResult.presentationMessages &&
    aiResult.presentationMessages.length > 0 &&
    !aiResult.optOutDetected
  ) {
    const steps = aiResult.presentationMessages.filter((s) => s.text.trim().length > 0);
    const historyMessages =
      existingMessages ?? (await d.getRecentMessages(conv.id, 30).catch(() => [] as MessageRecord[]));

    let lastInboundIdx = -1;
    for (let i = historyMessages.length - 1; i >= 0; i--) {
      if (historyMessages[i].direction === 'entrante') {
        lastInboundIdx = i;
        break;
      }
    }
    const outboundSinceInbound = (
      lastInboundIdx >= 0 ? historyMessages.slice(lastInboundIdx + 1) : historyMessages
    ).filter((m) => m.direction === 'saliente' && m.status !== 'fallback_wait_notice');

    const usedMatchedMessageIds = new Set<string>();
    const alreadySentMediaIds = new Set(
      outboundSinceInbound
        .filter((m) => Boolean(m.status?.startsWith('image:')))
        .map((m) => m.status!.slice('image:'.length)),
    );

    const waStart = performance.now();
    let remainingMediaSlots =
      conv.aiActive && within24hWindow && maxMediaForTurn > 0 ? maxMediaForTurn : 0;
    let remainingResendSlots = conv.aiActive && within24hWindow && !conv.optOut ? 1 : 0;

    const stepResults: Array<{
      stepIndex: number;
      text: string;
      alreadySent: boolean;
      existingMessage?: MessageRecord;
      textRes: Awaited<ReturnType<WhatsAppProvider['sendTextMessage']>>;
      media?: (typeof steps)[number]['media'];
      mediaRes?: Awaited<ReturnType<WhatsAppProvider['sendImageMessage']>>;
      sentAtIso: string;
      mediaSentAtIso?: string;
    }> = [];

    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      const normalizedCurrent = normalizeStepBody(step.text);
      const matchedExisting = outboundSinceInbound.find(
        (m) =>
          !usedMatchedMessageIds.has(m.id) &&
          !m.status?.startsWith('image:') &&
          normalizeStepBody(m.body) === normalizedCurrent,
      );

      if (matchedExisting) {
        usedMatchedMessageIds.add(matchedExisting.id);
        let mediaRes: Awaited<ReturnType<WhatsAppProvider['sendImageMessage']>> | undefined;
        let mediaSentAtIso: string | undefined;

        if (step.media && !alreadySentMediaIds.has(step.media.mediaId)) {
          const canSendAsResend = Boolean(
            step.media.isResend &&
              (step.media.purpose === 'garantia' || step.media.purpose === 'portada') &&
              remainingResendSlots > 0,
          );
          const canSendNormally = Boolean(
            !step.media.isResend && remainingMediaSlots > 0,
          );
          if (canSendNormally || canSendAsResend) {
            if (canSendAsResend) {
              remainingResendSlots -= 1;
            } else {
              remainingMediaSlots -= 1;
            }
            const availability = await verifyImageUrl(step.media.imageUrl);
            if (!availability.accessible) {
              mediaRes = {
                sent: false,
                error:
                  availability.reason ||
                  `La imagen "${step.media.title}" no está disponible públicamente.`,
              };
              mediaSentAtIso = new Date().toISOString();
            } else {
              const effectiveCaption = step.media.purpose === 'garantia' ? '' : step.media.caption;
              mediaRes = await provider.sendImageMessage(
                phone,
                step.media.imageUrl,
                effectiveCaption,
              );
              mediaSentAtIso = new Date().toISOString();
            }
          }
        }

        stepResults.push({
          stepIndex: idx,
          text: step.text,
          alreadySent: true,
          existingMessage: matchedExisting,
          textRes: { sent: true, messageId: matchedExisting.waMessageId },
          media: step.media || undefined,
          mediaRes,
          sentAtIso: matchedExisting.createdAt || new Date().toISOString(),
          mediaSentAtIso,
        });
        continue;
      }

      const textRes = await provider.sendTextMessage(phone, step.text);
      const sentAtIso = new Date().toISOString();
      let mediaRes: Awaited<ReturnType<WhatsAppProvider['sendImageMessage']>> | undefined;
      let mediaSentAtIso: string | undefined;

      if (!textRes.sent) {
        stepResults.push({
          stepIndex: idx,
          text: step.text,
          alreadySent: false,
          textRes,
          sentAtIso,
        });
        break;
      }

      const canSendAsResend = Boolean(
        step.media?.isResend &&
          (step.media.purpose === 'garantia' || step.media.purpose === 'portada') &&
          remainingResendSlots > 0,
      );
      const canSendNormally = Boolean(
        step.media && !step.media.isResend && remainingMediaSlots > 0,
      );

      if (
        step.media &&
        !alreadySentMediaIds.has(step.media.mediaId) &&
        (canSendNormally || canSendAsResend)
      ) {
        if (canSendAsResend) {
          remainingResendSlots -= 1;
        } else {
          remainingMediaSlots -= 1;
        }
        const availability = await verifyImageUrl(step.media.imageUrl);
        if (!availability.accessible) {
          mediaRes = {
            sent: false,
            error:
              availability.reason ||
              `La imagen "${step.media.title}" no está disponible públicamente.`,
          };
          mediaSentAtIso = new Date().toISOString();
        } else {
          const effectiveCaption = step.media.purpose === 'garantia' ? '' : step.media.caption;
          mediaRes = await provider.sendImageMessage(
            phone,
            step.media.imageUrl,
            effectiveCaption,
          );
          mediaSentAtIso = new Date().toISOString();
        }
      }

      stepResults.push({
        stepIndex: idx,
        text: step.text,
        alreadySent: false,
        textRes,
        media: step.media || undefined,
        mediaRes,
        sentAtIso,
        mediaSentAtIso,
      });

      if (idx < steps.length - 1 && stepGapMs > 0) {
        await sleepMs(stepGapMs);
      }
    }

    const whatsappSendMs = Math.round(performance.now() - waStart);
    const failedStep = stepResults.find((r) => !r.alreadySent && !r.textRes.sent) || null;
    const completedStepsCount = stepResults.filter((r) => r.textRes.sent).length;
    const allStepsCompleted = !failedStep && completedStepsCount === steps.length;

    d.recordResponseTiming({
      source: 'whatsapp',
      taskType: 'normal',
      conversationId: conv.id,
      customerLabel: conv.customerName || phone,
      modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
      ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
      debounceMs,
      dbReadMs,
      geminiMs,
      validatorMs,
      retryWaitMs,
      whatsappSendMs,
      totalMs: debounceMs + dbReadMs + geminiMs + validatorMs + retryWaitMs + whatsappSendMs,
      regenerated: aiResult.regenerated,
      retriesCount,
      ok: allStepsCompleted,
    });

    if (completedStepsCount === 0) {
      const errText =
        failedStep?.textRes.error ||
        'No se pudo enviar la presentación automática por WhatsApp.';
      await d.markConversationHumanAttention({
        conversationId: conv.id,
        customerId: conv.customerId,
        commercialStatus: conv.commercialStatus,
        needsHuman: true,
        humanReason: errText,
      });
      return {
        sent: false,
        savedReply: null,
        error: errText,
        partialFailure: false,
        failedStepIndex: failedStep?.stepIndex ?? 0,
        sentStepsCount: 0,
      };
    }

    const partialReason = failedStep
      ? `[Envío parcial en WhatsApp] Falló el paso ${failedStep.stepIndex + 1}/${steps.length} tras enviar ${completedStepsCount} mensaje(s): ${failedStep.textRes.error || 'Error enviando mensaje por WhatsApp.'}`
      : '';

    if (failedStep) {
      console.error(
        `[WhatsApp ReplyDispatcher] Envío parcial en conversación ${conv.id}: falló paso ${failedStep.stepIndex + 1}/${steps.length}. ${failedStep.textRes.error || ''}`,
      );
    }

    let firstSaved: MessageRecord | null = null;
    let firstExisting: MessageRecord | null = null;
    const mediaErrors: string[] = [];

    for (const item of stepResults) {
      if (item.alreadySent && item.existingMessage && !firstExisting) {
        firstExisting = item.existingMessage;
      }

      if (!item.alreadySent && item.textRes.sent) {
        const msgRec = await d.saveMessageAndTouchConversation({
          conversationId: conv.id,
          customerId: conv.customerId,
          direction: 'saliente',
          body: item.text,
          waMessageId: item.textRes.messageId,
          sender: 'ia',
          status: aiResult.needsHumanReview ? 'needs_human_review' : 'sent',
          commercialStatus: aiResult.suggestedStatus,
          linkSent: nextLinkSent,
          optOut: false,
          aiActive: conv.aiActive,
          needsHuman: failedStep ? true : aiResult.needsHumanReview,
          humanReason: failedStep
            ? partialReason
            : aiResult.needsHumanReview
              ? 'Solicitó atención humana o confirmación.'
              : '',
          productId: item.stepIndex === 0 ? productId : undefined,
          productConfirmed: item.stepIndex === 0 ? productConfirmed : undefined,
          extractedCustomerName: item.stepIndex === 0 ? aiResult.extractedCustomerName : undefined,
          extractedCustomerCity: item.stepIndex === 0 ? aiResult.extractedCustomerCity : undefined,
          extractedCustomerCountry:
            item.stepIndex === 0 ? aiResult.extractedCustomerCountry : undefined,
          presentationIncomplete: failedStep ? true : false,
          createdAtIso: item.sentAtIso,
        });
        if (!firstSaved) firstSaved = msgRec;
      }

      if (item.media && item.mediaRes) {
        if (item.mediaRes.sent) {
          await Promise.all([
            d.recordMediaSend({
              customerId: conv.customerId,
              mediaId: item.media.mediaId,
            }),
            d.saveMessageAndTouchConversation({
              conversationId: conv.id,
              customerId: conv.customerId,
              direction: 'saliente',
              body: item.media.purpose === 'garantia' ? '' : item.media.caption,
              waMessageId: item.mediaRes.messageId,
              sender: 'ia',
              status: `image:${item.media.mediaId}`,
              commercialStatus: aiResult.suggestedStatus,
              presentationIncomplete: failedStep ? true : false,
              createdAtIso: item.mediaSentAtIso || new Date().toISOString(),
            }),
          ]);
        } else {
          mediaErrors.push(
            item.mediaRes.error ||
              `No se pudo enviar la imagen "${item.media.title}" por WhatsApp; se continuó con el resto.`,
          );
        }
      }
    }

    const postWrites: Array<Promise<unknown>> = [];
    if (mediaErrors.length > 0) {
      postWrites.push(
        d.recordConversationMediaError({
          customerId: conv.customerId,
          errorText: mediaErrors.join(' '),
        }),
      );
    } else if (aiResult.mediaError) {
      postWrites.push(
        d.recordConversationMediaError({
          customerId: conv.customerId,
          errorText: aiResult.mediaError,
        }),
      );
    }

    if (failedStep) {
      postWrites.push(
        d.markConversationHumanAttention({
          conversationId: conv.id,
          customerId: conv.customerId,
          commercialStatus: aiResult.suggestedStatus || conv.commercialStatus,
          needsHuman: true,
          humanReason: partialReason,
        }),
      );
      await Promise.all(postWrites);
      return {
        sent: false,
        partialFailure: true,
        failedStepIndex: failedStep.stepIndex,
        sentStepsCount: completedStepsCount,
        savedReply: firstSaved || firstExisting,
        error: partialReason,
      };
    }

    if (
      conv.aiActive &&
      aiResult.suggestedStatus !== 'compra_confirmada' &&
      aiResult.suggestedStatus !== 'compra_reportada' &&
      aiResult.suggestedStatus !== 'no_interesado'
    ) {
      postWrites.push(
        d.scheduleFollowupTasksForCustomer({
          customerId: conv.customerId,
          conversationId: conv.id,
          lastCustomerMessageAtIso: lastCustomerMessageAtIso || conv.lastCustomerMessageAt,
          settings,
          isSimulator: false,
        }),
      );
    } else {
      postWrites.push(d.cancelAllPendingTasksForCustomer(conv.customerId));
    }

    await Promise.all(postWrites);
    return {
      sent: true,
      savedReply: firstSaved || firstExisting,
      sentStepsCount: completedStepsCount,
    };
  }

  const rawSelectedMediaList =
    aiResult.selectedMediaItems && aiResult.selectedMediaItems.length > 0
      ? aiResult.selectedMediaItems
      : aiResult.selectedMedia
        ? [aiResult.selectedMedia]
        : [];
  const selectedMediaList: SelectedMediaOutput[] = [];
  if (!aiResult.optOutDetected && conv.aiActive && within24hWindow && !conv.optOut) {
    let remainingSlots = Math.max(0, maxMediaForTurn);
    let remainingResend = 1;
    for (const item of rawSelectedMediaList) {
      if (item.isResend && (item.purpose === 'garantia' || item.purpose === 'portada')) {
        if (remainingResend > 0) {
          selectedMediaList.push(item);
          remainingResend -= 1;
        }
      } else if (remainingSlots > 0) {
        selectedMediaList.push(item);
        remainingSlots -= 1;
      }
    }
  }

  const waStart = performance.now();
  const sendRes = await provider.sendTextMessage(phone, aiResult.replyText);
  const imageSendOutcomes: Array<{
    media: (typeof selectedMediaList)[number];
    res: Awaited<ReturnType<WhatsAppProvider['sendImageMessage']>>;
  }> = [];
  if (sendRes.sent && selectedMediaList.length > 0) {
    for (const mediaItem of selectedMediaList) {
      const availability = await verifyImageUrl(mediaItem.imageUrl);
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
      const effectiveCaption = mediaItem.purpose === 'garantia' ? '' : mediaItem.caption;
      const imgRes = await provider.sendImageMessage(
        phone,
        mediaItem.imageUrl,
        effectiveCaption,
      );
      imageSendOutcomes.push({ media: mediaItem, res: imgRes });
    }
  }
  const whatsappSendMs = Math.round(performance.now() - waStart);

  d.recordResponseTiming({
    source: 'whatsapp',
    taskType: 'normal',
    conversationId: conv.id,
    customerLabel: conv.customerName || phone,
    modelUsed: aiResult.modelUsed || settings.primaryGeminiModel,
    ...buildResponseTimingAttemptMeta(aiResult, settings.primaryGeminiModel),
    debounceMs,
    dbReadMs,
    geminiMs,
    validatorMs,
    retryWaitMs,
    whatsappSendMs,
    totalMs: debounceMs + dbReadMs + geminiMs + validatorMs + retryWaitMs + whatsappSendMs,
    regenerated: aiResult.regenerated,
    retriesCount,
    ok: sendRes.sent,
  });

  if (!sendRes.sent) {
    const errText = sendRes.error || 'No se pudo enviar la respuesta automática por WhatsApp.';
    await d.markConversationHumanAttention({
      conversationId: conv.id,
      customerId: conv.customerId,
      commercialStatus: conv.commercialStatus,
      needsHuman: true,
      humanReason: errText,
    });
    return { sent: false, savedReply: null, error: errText };
  }

  const baseMs = Date.now();
  const textCreatedAtIso = new Date(baseMs).toISOString();

  const savedReply = await d.saveMessageAndTouchConversation({
    conversationId: conv.id,
    customerId: conv.customerId,
    direction: 'saliente',
    body: aiResult.replyText,
    waMessageId: sendRes.messageId,
    sender: 'ia',
    status: aiResult.isPurchaseAccessNotification
      ? 'purchase_access_notification'
      : aiResult.needsHumanReview
        ? 'needs_human_review'
        : 'sent',
    commercialStatus: aiResult.linkIncluded ? 'enlace_enviado' : aiResult.suggestedStatus,
    linkSent: nextLinkSent,
    optOut: aiResult.optOutDetected,
    aiActive: aiResult.optOutDetected ? false : conv.aiActive,
    needsHuman: aiResult.needsHumanReview,
    humanReason: aiResult.isPurchaseAccessNotification
      ? 'Compra declarada por el cliente y notificación de acceso enviada.'
      : aiResult.needsHumanReview
        ? 'Solicitó atención humana o confirmación.'
        : '',
    productId,
    productConfirmed,
    extractedCustomerName: aiResult.extractedCustomerName,
    extractedCustomerCity: aiResult.extractedCustomerCity,
    extractedCustomerCountry: aiResult.extractedCustomerCountry,
    purchaseDeclared:
      aiResult.suggestedStatus === 'compra_reportada' || aiResult.isPurchaseAccessNotification
        ? true
        : undefined,
    purchaseDeclaredAt:
      aiResult.suggestedStatus === 'compra_reportada' || aiResult.isPurchaseAccessNotification
        ? textCreatedAtIso
        : undefined,
    accessNotificationSent: aiResult.isPurchaseAccessNotification ? true : undefined,
    accessNotificationSentAt: aiResult.isPurchaseAccessNotification
      ? textCreatedAtIso
      : undefined,
    createdAtIso: textCreatedAtIso,
  });

  const postSendWrites: Array<Promise<unknown>> = [];
  const mediaErrors: string[] = [];
  for (let idx = 0; idx < imageSendOutcomes.length; idx++) {
    const { media, res } = imageSendOutcomes[idx];
    if (res.sent) {
      const imgCreatedAtIso = new Date(baseMs + (idx + 1) * 15).toISOString();
      postSendWrites.push(
        d.recordMediaSend({
          customerId: conv.customerId,
          mediaId: media.mediaId,
        }),
        d.saveMessageAndTouchConversation({
          conversationId: conv.id,
          customerId: conv.customerId,
          direction: 'saliente',
          body: media.purpose === 'garantia' ? '' : media.caption,
          waMessageId: res.messageId,
          sender: 'ia',
          status: `image:${media.mediaId}`,
          commercialStatus: aiResult.suggestedStatus,
          createdAtIso: imgCreatedAtIso,
        }),
      );
    } else {
      mediaErrors.push(
        res.error ||
          `No se pudo enviar la imagen "${media.title}" por WhatsApp; se continuó con el resto.`,
      );
    }
  }

  if (mediaErrors.length > 0) {
    postSendWrites.push(
      d.recordConversationMediaError({
        customerId: conv.customerId,
        errorText: mediaErrors.join(' '),
      }),
    );
  } else if (aiResult.mediaError) {
    postSendWrites.push(
      d.recordConversationMediaError({
        customerId: conv.customerId,
        errorText: aiResult.mediaError,
      }),
    );
  }

  if (
    !aiResult.optOutDetected &&
    conv.aiActive &&
    aiResult.suggestedStatus !== 'compra_confirmada' &&
    aiResult.suggestedStatus !== 'compra_reportada' &&
    aiResult.suggestedStatus !== 'no_interesado'
  ) {
    postSendWrites.push(
      d.scheduleFollowupTasksForCustomer({
        customerId: conv.customerId,
        conversationId: conv.id,
        lastCustomerMessageAtIso: lastCustomerMessageAtIso || conv.lastCustomerMessageAt,
        settings,
        isSimulator: false,
      }),
    );
  } else {
    postSendWrites.push(d.cancelAllPendingTasksForCustomer(conv.customerId));
  }

  await Promise.all(postSendWrites);
  return { sent: true, savedReply };
}
