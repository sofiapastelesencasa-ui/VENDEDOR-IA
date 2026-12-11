import type { AISalesTurnResult, MessageRecord } from '../../shared/types.ts';

export interface SimulatorSendMessageResponse {
  aiResult: AISalesTurnResult | null;
  conversationId: string;
  savedReply: MessageRecord | null;
  alreadyAnswered?: boolean;
  recoveryQueued?: boolean;
  failedInboundMessageId?: string;
}

export interface SimulatorMessageUiOutcome {
  nextChatStatus: 'idle' | 'recovering' | 'success';
  technicalError: string | null;
  nextInspection: AISalesTurnResult | null;
  preservePreviousInspection: boolean;
  clearInput: boolean;
  recoveredReply: MessageRecord | null;
  alreadyAnswered: boolean;
  recoveryQueued: boolean;
  failedInboundMessageId: string | null;
  conversationId: string;
}

export function resolveSimulatorMessageOutcome(
  res: SimulatorSendMessageResponse | null | undefined,
): SimulatorMessageUiOutcome {
  if (!res) {
    return {
      nextChatStatus: 'idle',
      technicalError: 'Respuesta vacía del simulador.',
      nextInspection: null,
      preservePreviousInspection: true,
      clearInput: false,
      recoveredReply: null,
      alreadyAnswered: false,
      recoveryQueued: false,
      failedInboundMessageId: null,
      conversationId: '',
    };
  }

  const aiResult = res.aiResult ?? null;
  const recoveredReply = res.savedReply ?? null;
  const conversationId = res.conversationId || '';
  const failedInboundMessageId = res.failedInboundMessageId || null;

  if (res.alreadyAnswered || !aiResult) {
    if (res.alreadyAnswered || recoveredReply) {
      return {
        nextChatStatus: recoveredReply ? 'success' : 'idle',
        technicalError: aiResult?.mediaError || null,
        nextInspection: aiResult,
        preservePreviousInspection: !aiResult,
        clearInput: true,
        recoveredReply,
        alreadyAnswered: Boolean(res.alreadyAnswered),
        recoveryQueued: false,
        failedInboundMessageId,
        conversationId,
      };
    }

    if (res.recoveryQueued) {
      return {
        nextChatStatus: 'recovering',
        technicalError: null,
        nextInspection: null,
        preservePreviousInspection: true,
        clearInput: true,
        recoveredReply: null,
        alreadyAnswered: false,
        recoveryQueued: true,
        failedInboundMessageId,
        conversationId,
      };
    }

    return {
      nextChatStatus: 'idle',
      technicalError: 'La respuesta automática no incluyó resultado de análisis.',
      nextInspection: null,
      preservePreviousInspection: true,
      clearInput: true,
      recoveredReply: null,
      alreadyAnswered: false,
      recoveryQueued: false,
      failedInboundMessageId,
      conversationId,
    };
  }

  if (aiResult.aiUnavailable) {
    if (res.recoveryQueued) {
      return {
        nextChatStatus: 'recovering',
        technicalError: null,
        nextInspection: null,
        preservePreviousInspection: true,
        clearInput: true,
        recoveredReply,
        alreadyAnswered: false,
        recoveryQueued: true,
        failedInboundMessageId,
        conversationId,
      };
    }

    return {
      nextChatStatus: 'idle',
      technicalError:
        aiResult.technicalError ||
        'Error temporal en Gemini. Recuperación silenciosa en segundo plano activada.',
      nextInspection: aiResult,
      preservePreviousInspection: false,
      clearInput: true,
      recoveredReply,
      alreadyAnswered: false,
      recoveryQueued: false,
      failedInboundMessageId,
      conversationId,
    };
  }

  if (aiResult.escalatedToHuman || !recoveredReply) {
    const detail =
      aiResult.validatorReasons.length > 0
        ? aiResult.validatorReasons.join(' | ')
        : aiResult.reasoning || 'No se pudo generar una respuesta automática válida.';
    return {
      nextChatStatus: 'idle',
      technicalError: `Bloqueado por validador: ${detail}`,
      nextInspection: aiResult,
      preservePreviousInspection: false,
      clearInput: true,
      recoveredReply,
      alreadyAnswered: false,
      recoveryQueued: false,
      failedInboundMessageId,
      conversationId,
    };
  }

  return {
    nextChatStatus: 'success',
    technicalError: aiResult.mediaError || null,
    nextInspection: aiResult,
    preservePreviousInspection: false,
    clearInput: true,
    recoveredReply,
    alreadyAnswered: false,
    recoveryQueued: false,
    failedInboundMessageId,
    conversationId,
  };
}
