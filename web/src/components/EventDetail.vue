<script setup lang="ts">
import { nextTick, onMounted, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Session } from '../api.ts';
import { formatMoment } from '../i18n.ts';
import { usePolling } from '../polling.ts';
import { MESSAGE, type MessageDetail } from '../queries.ts';
import StatusText from './StatusText.vue';

const { session, id } = defineProps<{ session: Session; id: string }>();
const emit = defineEmits<{ close: [] }>();
const { locale } = useI18n();
const { data } = usePolling(
  () => session.query<{ message: MessageDetail | null }>(MESSAGE, { id }).then((r) => ({ id, message: r.message })),
  () => id,
);
// O detalhe abre na outra coluna (ou no topo, em tela estreita): sem mover o foco, quem usa teclado nao percebe.
const heading = useTemplateRef('heading');
const focus = () => nextTick(() => heading.value?.focus());
onMounted(focus);
watch(() => id, focus);
</script>
<template>
  <section>
    <div class="cabecalho">
      <h2 ref="heading" tabindex="-1">{{ $t('detalhe.titulo') }}</h2>
      <button type="button" class="link fim" @click="emit('close')">{{ $t('detalhe.fechar') }}</button>
    </div>
    <p v-if="data?.id !== id" class="vazio">{{ $t('carregando') }}</p>
    <p v-else-if="!data.message" class="vazio">{{ $t('detalhe.inexistente') }}</p>
    <div v-else class="cartao">
      <div class="item">
        <div class="linha"><span class="nome">{{ data.message.type }}</span><StatusText :status="data.message.status" /></div>
        <div class="linha secundario"><span>{{ $t('detalhe.id') }}</span><span>{{ data.message.eventId }}</span></div>
        <div v-if="data.message.partitionKey" class="linha secundario"><span>{{ $t('eventos.chave') }}</span><span>{{ data.message.partitionKey }}</span></div>
        <div v-if="data.message.subject" class="linha secundario"><span>{{ $t('detalhe.assunto') }}</span><span>{{ data.message.subject }}</span></div>
        <div class="linha secundario"><span>{{ $t('eventos.origem') }}</span><span>{{ data.message.source }}</span></div>
        <div class="linha secundario"><span>{{ $t('eventos.recebido') }}</span><span>{{ formatMoment(data.message.createdAt, locale) }}</span></div>
      </div>
      <div v-for="delivery in data.message.deliveries" :key="delivery.id" class="item">
        <div class="linha"><span class="nome">{{ delivery.destination.name }}</span><StatusText :status="delivery.status" /></div>
        <span v-if="delivery.sequence" class="secundario">{{ $t('detalhe.sequencia', { n: delivery.sequence }) }}</span>
        <span v-if="!delivery.history.length" class="secundario">{{ $t('detalhe.semTentativa') }}</span>
        <div v-for="attempt in delivery.history" :key="attempt.number" class="linha secundario">
          <span>{{ $t('detalhe.tentativa', { n: attempt.number }) }}: <StatusText :status="attempt.outcome" /><template v-if="attempt.error"> ({{ attempt.error }})</template></span>
          <span>{{ formatMoment(attempt.startedAt, locale) }}, {{ $t('detalhe.duracao', { n: $n(attempt.durationMs) }) }}</span>
        </div>
      </div>
    </div>
  </section>
</template>
