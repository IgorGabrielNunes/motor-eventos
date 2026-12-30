<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Session } from '../api.ts';
import { formatMoment } from '../i18n.ts';
import { usePolling } from '../polling.ts';
import { DELIVERIES, DELIVERY_FILTERS, type Delivery, type Page } from '../queries.ts';
import ListState from './ListState.vue';
import StatusText from './StatusText.vue';
import TabButtons from './TabButtons.vue';

const { session } = defineProps<{ session: Session }>();
const emit = defineEmits<{ select: [id: string] }>();
const { t, locale } = useI18n();
const filter = ref<keyof typeof DELIVERY_FILTERS>('problemas');
const first = ref(20);
const { data, error } = usePolling(
  () => session.query<{ deliveries: Page<Delivery> }>(DELIVERIES, { status: DELIVERY_FILTERS[filter.value], first: first.value }).then((r) => ({ ...r.deliveries, filter: filter.value })),
  () => [filter.value, first.value],
);
const page = computed(() => (data.value?.filter === filter.value ? data.value : null));
const tabs = computed(() => ({ problemas: t('entregas.problemas'), andamento: t('entregas.andamento'), concluidas: t('entregas.concluidas') }));
</script>
<template>
  <section>
    <div class="cabecalho">
      <h2>{{ $t('entregas.titulo') }}</h2>
      <TabButtons v-model="filter" :options="tabs" :label="$t('entregas.titulo')" />
    </div>
    <ListState v-model="first" :error="error" :loaded="!!page" :count="page?.nodes.length ?? 0" :more="page?.pageInfo.hasNextPage ?? false" :empty="filter === 'problemas' ? $t('entregas.vazioProblemas') : $t('vazio')">
      <div class="tabela">
        <table>
          <thead>
            <tr>
              <th>{{ $t('entregas.estado') }}</th>
              <th>{{ $t('entregas.destino') }}</th>
              <th>{{ $t('eventos.tipo') }}</th>
              <th>{{ $t('eventos.chave') }}</th>
              <th class="numero">{{ $t('entregas.tentativas') }}</th>
              <th v-if="filter === 'problemas'">{{ $t('entregas.erro') }}</th>
              <th>{{ $t('entregas.atualizado') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="delivery in page!.nodes" :key="delivery.id">
              <td><StatusText :status="delivery.status" /></td>
              <td class="corta" :title="delivery.destination.name">{{ delivery.destination.name }}</td>
              <td class="corta" :title="delivery.message.type">{{ delivery.message.type }}</td>
              <td class="corta" :title="delivery.message.partitionKey ?? ''">{{ delivery.message.partitionKey ?? '–' }}</td>
              <td class="numero">{{ delivery.attempts }}</td>
              <td v-if="filter === 'problemas'" class="corta" :title="delivery.lastError ?? ''">{{ delivery.lastError ?? '–' }}</td>
              <td>{{ formatMoment(delivery.updatedAt, locale) }}</td>
              <td class="numero"><button type="button" class="link" @click="emit('select', delivery.message.id)">{{ $t('eventos.detalhar') }}</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </ListState>
  </section>
</template>
