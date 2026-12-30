<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { formatMoment } from '../i18n.ts';
import type { DestinationHealth, Page, Stream } from '../queries.ts';
import StatusText from './StatusText.vue';

defineProps<{ health: { destinationHealth: DestinationHealth[]; streams: Page<Stream> } | null }>();
const { locale } = useI18n();
const moment = (value: string) => formatMoment(value, locale.value);
</script>
<template>
  <section>
    <div class="cabecalho"><h2>{{ $t('filas.titulo') }}</h2></div>
    <p v-if="!health" class="vazio">{{ $t('carregando') }}</p>
    <p v-else-if="!health.streams.nodes.length" class="vazio">{{ $t('filas.vazio') }}</p>
    <div v-else class="cartao">
      <p class="secundario">{{ $t('filas.explicacao') }}</p>
      <div v-for="stream in health.streams.nodes" :key="stream.id" class="item">
        <div class="linha"><span class="nome">{{ stream.orderingKey }}</span><span class="aviso">{{ $t('filas.esperando', { n: $n(stream.queueSize) }) }}</span></div>
        <div class="linha secundario"><span>{{ stream.destination.name }}</span><span>{{ $t('filas.desde', { quando: moment(stream.blockedAt) }) }}</span></div>
      </div>
      <p v-if="health.streams.pageInfo.hasNextPage" class="secundario">{{ $t('limite', { n: health.streams.nodes.length }) }}</p>
    </div>
  </section>
  <section>
    <div class="cabecalho"><h2>{{ $t('destinos.titulo') }}</h2></div>
    <p v-if="!health" class="vazio">{{ $t('carregando') }}</p>
    <p v-else-if="!health.destinationHealth.length" class="vazio">{{ $t('destinos.vazio') }}</p>
    <div v-else class="cartao">
      <div v-for="row in health.destinationHealth" :key="row.destination.id" class="item">
        <div class="linha"><span class="nome">{{ row.destination.name }}</span><StatusText group="circuito" :status="row.status === 'PAUSED' ? 'PAUSED' : row.circuit" /></div>
        <div class="linha secundario"><span>{{ $t('destinos.andamento') }}</span><span>{{ $n(row.inProgress) }}</span></div>
        <div class="linha secundario"><span>{{ $t('destinos.esperando') }}</span><span>{{ $n(row.waiting) }}</span></div>
        <div class="linha secundario"><span>{{ $t('destinos.mortas') }}</span><span :class="{ aviso: row.dead }">{{ $n(row.dead) }}</span></div>
        <span v-if="row.oldestPendingAt" class="secundario">{{ $t('destinos.maisAntiga', { quando: moment(row.oldestPendingAt) }) }}</span>
      </div>
    </div>
  </section>
</template>
