import type { SecureHttpClient } from '../../../shared/egress/http-client.js';
import { describeHttpError, maskedSnippet, outcomeOfError, outcomeOfStatus } from '../../../shared/egress/outcome.js';
import { signWebhook } from '../../../shared/webhook-signature.js';
import type { AttemptResult } from '../domain/delivery.js';
import type { DeliveryAdapter, DeliveryRequest, DeliveryTarget } from '../domain/delivery-adapter.js';

/** Header HTTP so carrega ASCII; o resto vai em percent-encoding (UTF-8). */
export const headerValue = (value: string): string => value.replace(/[^\x20-\x7e]+|%/g, encodeURIComponent);

export class HttpDeliveryAdapter implements DeliveryAdapter {
  constructor(private readonly http: SecureHttpClient) {}

  async deliver(target: DeliveryTarget, request: DeliveryRequest): Promise<AttemptResult> {
    const startedAt = new Date();
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const body = JSON.stringify(request.event);
      const response = await this.http.post({
        url: target.url,
        body,
        timeoutMs: target.timeoutMs,
        maxResponseBytes: 16 * 1024,
        headers: {
          'content-type': 'application/cloudevents+json; charset=utf-8',
          ...signWebhook(target.secrets, request.deliveryId, body),
          'x-motor-message-id': request.messageId,
          'x-motor-attempt': String(request.attempt),
          ...(request.orderingKey !== null ? { 'x-motor-ordering-key': headerValue(request.orderingKey) } : {}),
          ...(request.sequence !== null ? { 'x-motor-sequence': request.sequence } : {}),
          ...(request.traceparent ? { traceparent: request.traceparent } : {}),
        },
      });
      const outcome = outcomeOfStatus(response.status);
      return {
        outcome,
        startedAt,
        durationMs: elapsed(),
        httpStatus: response.status,
        responseSnippet: maskedSnippet(response.body),
        ...(outcome === 'SUCCESS' ? {} : { error: `HTTP ${response.status}` }),
      };
    } catch (err) {
      return { outcome: outcomeOfError(err), startedAt, durationMs: elapsed(), error: describeHttpError(err).slice(0, 500) };
    }
  }
}
