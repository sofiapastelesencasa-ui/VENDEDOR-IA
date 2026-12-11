import type {
  AISalesTurnResult,
  ConversationRecord,
  CustomerRecord,
  MessageRecord,
  PlatformSettings,
  SelectedMediaOutput,
} from '../../shared/types.ts';
import {
  cancelAllPendingTasksForCustomer,
  recordConversationMediaError,
  recordMediaSend,
  saveMessageAndTouchConversation,
  scheduleFollowupTasksForCustomer,
} from '../db/repository.ts';
import {
  checkPublicImageUrlAccessible,
  type PublicImageCheckFn,
} from './mediaAvailability.ts';

export async function persistSimulatorAiReply(params: {
  aiResult: AISalesTurnResult;
  conversation: ConversationRecord;
  customer: CustomerRecord;
  settings: PlatformSettings;
  maxMediaForTurn: number;
  lastInboundCreatedAt?: string;
  productId?: string | null;
  productConfirmed?: boolean;
  checkImageUrl?: PublicImageCheckFn;
}): Promise<MessageRecord | null> {
  const {
    aiResult,
    conversation,
    customer,
    settings,
    maxMediaForTurn,
    lastInboundCreatedAt,
    productId,
    productConfirmed,
    checkImageUrl,
  } = params;
  const verifyImageUrl: PublicImageCheckFn = checkImageUrl || checkPublicImageUrlAccessible;

  const isCtaTurn = Boolean(aiResult.ctaEnrollment && !aiResult.optOutDetected);
  const presentationSteps =
    !isCtaTurn &&
    !aiResult.optOutDetected &&
    aiResult.presentationMessages &&
    aiResult.presentationMessages.length > 0
      ? aiResult.presentationMessages.filter((s) => s.text.trim().length > 0)
      : null;

  const hasValidReplyText = isCtaTurn
    ? Boolean(aiResult.ctaEnrollment?.bodyText.trim())
    : Boolean(presentationSteps && presentationSteps.length > 0) ||
      Boolean((aiResult.replyText || '').trim());

  if (aiResult.aiUnavailable || !hasValidReplyText) {
    return null;
  }

  const baseMs = Date.now();
  const textCreatedAtIso = new Date(baseMs).toISOString();

  let savedReply: MessageRecord | null = null;
  const postWrites: Array<Promise<unknown>> = [];
  const mediaErrors: string[] = [];

  if (presentationSteps && presentationSteps.length > 0) {
    let remainingSlots = Math.max(0, maxMediaForTurn);
    let remainingResendSlots = conversation.aiActive && !conversation.optOut ? 1 : 0;

    for (let idx = 0; idx < presentationSteps.length; idx++) {
      const step = presentationSteps[idx];
      const stepTextIso = new Date(baseMs + idx * 1500).toISOString();
      const msgRec = await saveMessageAndTouchConversation({
        conversationId: conversation.id,
        customerId: customer.id,
        direction: 'saliente',
        body: step.text,
        sender: 'ia',
        status: aiResult.needsHumanReview ? 'needs_human_review' : 'simulated',
        commercialStatus: aiResult.suggestedStatus,
        linkSent: aiResult.linkIncluded ? true : conversation.linkSent ? undefined : false,
        optOut: false,
        aiActive: true,
        needsHuman: aiResult.needsHumanReview,
        humanReason: aiResult.needsHumanReview
          ? 'Solicitó atención humana o confirmación.'
          : '',
        productId: idx === 0 ? productId : undefined,
        productConfirmed: idx === 0 ? productConfirmed : undefined,
        extractedCustomerName: idx === 0 ? aiResult.extractedCustomerName : undefined,
        extractedCustomerCity: idx === 0 ? aiResult.extractedCustomerCity : undefined,
        extractedCustomerCountry: idx === 0 ? aiResult.extractedCustomerCountry : undefined,
        createdAtIso: stepTextIso,
      });
      if (!savedReply) savedReply = msgRec;

      const canSendAsResend = Boolean(
        step.media?.isResend &&
          (step.media.purpose === 'garantia' || step.media.purpose === 'portada') &&
          remainingResendSlots > 0,
      );
      const canSendNormally = Boolean(step.media && !step.media.isResend && remainingSlots > 0);

      if (step.media && (canSendNormally || canSendAsResend)) {
        if (canSendAsResend) {
          remainingResendSlots -= 1;
        } else {
          remainingSlots -= 1;
        }
        const mediaItem = step.media;
        const availability = await verifyImageUrl(mediaItem.imageUrl);
        if (!availability.accessible) {
          mediaErrors.push(
            availability.reason ||
              `La imagen "${mediaItem.title}" no está disponible públicamente.`,
          );
        } else {
          const imgCreatedAtIso = new Date(baseMs + idx * 1500 + 15).toISOString();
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
                commercialStatus: aiResult.suggestedStatus,
                createdAtIso: imgCreatedAtIso,
              }),
            ]);
          } catch (mediaErr) {
            mediaErrors.push(
              mediaErr instanceof Error
                ? mediaErr.message
                : 'Error guardando imagen en simulador.',
            );
          }
        }
      }
    }
  } else {
    const savedStatus = isCtaTurn
      ? aiResult.ctaEnrollment?.headerMediaId
        ? `cta_url:${aiResult.ctaEnrollment.headerMediaId}`
        : 'cta_url'
      : aiResult.isPurchaseAccessNotification
        ? 'purchase_access_notification'
        : aiResult.needsHumanReview
          ? 'needs_human_review'
          : 'simulated';

    savedReply = await saveMessageAndTouchConversation({
      conversationId: conversation.id,
      customerId: customer.id,
      direction: 'saliente',
      body: isCtaTurn ? aiResult.ctaEnrollment!.bodyText : aiResult.replyText,
      sender: 'ia',
      status: savedStatus,
      commercialStatus:
        isCtaTurn || aiResult.linkIncluded ? 'enlace_enviado' : aiResult.suggestedStatus,
      linkSent: aiResult.linkIncluded ? true : conversation.linkSent ? undefined : false,
      optOut: aiResult.optOutDetected,
      aiActive: !aiResult.optOutDetected,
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

    const rawMediaList = isCtaTurn
      ? []
      : aiResult.selectedMediaItems && aiResult.selectedMediaItems.length > 0
        ? aiResult.selectedMediaItems
        : aiResult.selectedMedia
          ? [aiResult.selectedMedia]
          : [];
    const selectedMediaList: SelectedMediaOutput[] = [];
    if (!aiResult.optOutDetected && conversation.aiActive && !conversation.optOut) {
      let remainingSlots = Math.max(0, maxMediaForTurn);
      let remainingResend = 1;
      for (const item of rawMediaList) {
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

    if (selectedMediaList.length > 0 && !aiResult.optOutDetected) {
      for (let idx = 0; idx < selectedMediaList.length; idx++) {
        const mediaItem = selectedMediaList[idx];
        const availability = await verifyImageUrl(mediaItem.imageUrl);
        if (!availability.accessible) {
          mediaErrors.push(
            availability.reason ||
              `La imagen "${mediaItem.title}" no está disponible públicamente.`,
          );
          continue;
        }
        const imgCreatedAtIso = new Date(baseMs + (idx + 1) * 15).toISOString();
        postWrites.push(
          Promise.all([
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
              commercialStatus: aiResult.suggestedStatus,
              createdAtIso: imgCreatedAtIso,
            }),
          ]).catch((mediaErr) => {
            mediaErrors.push(
              mediaErr instanceof Error
                ? mediaErr.message
                : 'Error guardando imagen en simulador.',
            );
          }),
        );
      }
    }
  }

  if (
    !aiResult.optOutDetected &&
    aiResult.suggestedStatus !== 'compra_confirmada' &&
    aiResult.suggestedStatus !== 'compra_reportada' &&
    aiResult.suggestedStatus !== 'no_interesado'
  ) {
    postWrites.push(
      scheduleFollowupTasksForCustomer({
        customerId: customer.id,
        conversationId: conversation.id,
        lastCustomerMessageAtIso: lastInboundCreatedAt,
        settings,
        isSimulator: true,
      }),
    );
  } else {
    postWrites.push(cancelAllPendingTasksForCustomer(customer.id, conversation.id));
  }

  await Promise.all(postWrites);

  const combinedMediaError =
    mediaErrors.length > 0 ? mediaErrors.join(' ') : aiResult.mediaError || '';
  if (combinedMediaError) {
    aiResult.mediaError = combinedMediaError;
    await recordConversationMediaError({
      customerId: customer.id,
      errorText: combinedMediaError,
    });
  }

  return savedReply;
}
