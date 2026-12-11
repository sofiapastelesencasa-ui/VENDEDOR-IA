export interface SendTextResult {
  sent: boolean;
  messageId?: string;
  pendingConfig?: boolean;
  error?: string;
}

export interface SignatureVerificationResult {
  valid: boolean;
  skippedNoSecret?: boolean;
  reason?: string;
}

export interface SendCtaUrlParams {
  to: string;
  bodyText: string;
  buttonDisplayText: string;
  buttonUrl: string;
  headerImageUrl?: string;
  footerText?: string;
}

export interface DownloadedMediaResult {
  ok: boolean;
  buffer?: Buffer;
  base64Data?: string;
  mimeType?: string;
  sha256?: string;
  pendingConfig?: boolean;
  error?: string;
}

export interface WhatsAppProvider {
  readonly providerName: string;
  isConfigured(): boolean;
  getMissingCredentials(): string[];
  verifyWebhookSignature(rawBody: Buffer | undefined, signatureHeader?: string): SignatureVerificationResult;
  sendTextMessage(to: string, body: string): Promise<SendTextResult>;
  sendImageMessage(to: string, imageUrl: string, caption?: string): Promise<SendTextResult>;
  sendCtaUrlMessage(params: SendCtaUrlParams): Promise<SendTextResult>;
  downloadMedia?(mediaId: string): Promise<DownloadedMediaResult>;
}
