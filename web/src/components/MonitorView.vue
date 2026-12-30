<script setup lang="ts">
import { computed, ref, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { can, type Session } from '../api.ts';
import { usePolling } from '../polling.ts';
import { ACTIVE_JOBS, HEALTH, JOBS, type Counter, type DestinationHealth, type Job, type Page, type Stream } from '../queries.ts';
import DeliveriesSection from './DeliveriesSection.vue';
import EventDetail from './EventDetail.vue';
import EventsSection from './EventsSection.vue';
import HealthCards from './HealthCards.vue';
import JobsSection from './JobsSection.vue';

const { session } = defineProps<{ session: Session }>();
const emit = defineEmits<{ expired: []; counters: [items: Counter[]] }>();
const { n, locale } = useI18n();

const access = { events: can(session, 'events:read'), jobs: can(session, 'jobs:read'), health: can(session, 'catalog:write', 'deliveries:replay') };
type Health = { destinationHealth: DestinationHealth[]; streams: Page<Stream> };
const { data, error, updatedAt } = usePolling(async () => {
  const [health, jobs] = await Promise.all([
    access.health ? session.query<Health>(HEALTH) : null,
    access.jobs ? session.query<{ jobs: Page<Job> }>(JOBS, { status: ACTIVE_JOBS, first: 100 }) : null,
  ]);
  return { health, jobs: jobs?.jobs ?? null };
});
const selected = ref<string | null>(null);

const counters = computed(() => {
  const items: Counter[] = [];
  const { health, jobs } = data.value ?? {};
  if (health) {
    const add = (key: string, pick: (d: DestinationHealth) => number) => {
      const count = health.destinationHealth.reduce((total, d) => total + pick(d), 0);
      items.push({ key, count, text: n(count) });
    };
    add('entregas', (d) => d.inProgress + d.waiting);
    add('falhas', (d) => d.dead);
    add('filas', (d) => d.blockedStreams);
  }
  if (jobs) items.push({ key: 'tarefas', count: jobs.nodes.length, text: `${n(jobs.nodes.length)}${jobs.pageInfo.hasNextPage ? '+' : ''}` });
  return items;
});
watchEffect(() => emit('counters', counters.value));
watchEffect(() => {
  if (error.value === 'nao-autenticado') emit('expired');
});
const time = computed(() => new Intl.DateTimeFormat(locale.value, { timeStyle: 'medium' }).format(updatedAt.value));
</script>
<template>
  <main class="largura">
    <p v-if="error" class="faixa" role="alert">
      {{ $te(`falha.${error}`) ? $t(`falha.${error}`) : $t('falha.erro') }}
      <template v-if="updatedAt">{{ $t('atualizado', { hora: time }) }}</template>
    </p>
    <p v-if="!access.events && !access.jobs && !access.health" class="faixa">{{ $t('falha.semAcesso') }}</p>
    <div class="colunas">
      <div class="coluna">
        <JobsSection v-if="access.jobs" :session="session" />
        <DeliveriesSection v-if="access.events" :session="session" @select="selected = $event" />
        <EventsSection v-if="access.events" :session="session" @select="selected = $event" />
      </div>
      <div class="coluna">
        <EventDetail v-if="selected" :id="selected" :session="session" @close="selected = null" />
        <HealthCards v-if="access.health" :health="data?.health ?? null" />
      </div>
    </div>
  </main>
</template>
