export const EXCHANGE_DELIVERIES = 'motor.deliveries';
export const EXCHANGE_JOBS = 'motor.jobs';
export const DLX_DELIVERIES = 'motor.dlx';
export const DLX_JOBS = 'motor.jobs.dlx';
export const DLQ_DELIVERIES = 'motor.dlq';
export const DLQ_JOBS = 'motor.jobs.dlq';

export const deliveryQueue = (destinationId: string): string => `dlv.${destinationId}`;
export const jobQueue = (definition: string): string => `job.${definition}`;
/** Fila e routing key tem o mesmo nome; o prefixo define a exchange. */
export const exchangeFor = (routingKey: string): string => (routingKey.startsWith('job.') ? EXCHANGE_JOBS : EXCHANGE_DELIVERIES);
