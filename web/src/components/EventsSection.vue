<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Session } from '../api.ts';
import { formatMoment } from '../i18n.ts';
import { usePolling } from '../polling.ts';
import { MESSAGES, type Message, type Page } from '../queries.ts';
import ListState from './ListState.vue';
import StatusText from './StatusText.vue';

const { session } = defineProps<{ session: Session }>();
const emit = defineEmits<{ select: [id: string] }>();
const { locale } = useI18n();
const status = ref('');
const type = ref('');
const partitionKey = ref('');
const first = ref(20);
const filter = computed(() => ({ ...(status.value ? { status: status.value } : {}), ...(type.value ? { type: type.value } : {}), ...(partitionKey.value ? { partitionKey: partitionKey.value } : {}) }));
const { data, error } = usePolling(
  () => session.query<{ messages: Page<Message> }>(MESSAGES, { filter: filter.value, first: first.value }).then((r) => r.messages),
  () => [filter.value, first.value],
);
</script>
<template>
  <section>
    <div class="cabecalho"><h2>{{ $t('eventos.titulo') }}</h2></div>
    <div class="filtros">
      <select v-model="status" class="campo" :aria-label="$t('eventos.titulo')">
        <option value="">{{ $t('eventos.todos') }}</option>
        <option value="ROUTED">{{ $t('eventos.roteados') }}</option>
        <option value="UNROUTED">{{ $t('eventos.semDestino') }}</option>
      </select>
      <input v-model.lazy.trim="type" class="campo" type="search" :placeholder="$t('eventos.buscarTipo')" :aria-label="$t('eventos.buscarTipo')" />
      <input v-model.lazy.trim="partitionKey" class="campo" type="search" :placeholder="$t('eventos.buscarChave')" :aria-label="$t('eventos.buscarChave')" />
    </div>
    <ListState v-model="first" :error="error" :loaded="!!data" :count="data?.nodes.length ?? 0" :more="data?.pageInfo.hasNextPage ?? false" :empty="$t('vazio')">
      <div class="tabela">
        <table>
          <thead>
            <tr>
              <th>{{ $t('eventos.tipo') }}</th>
              <th>{{ $t('eventos.chave') }}</th>
              <th>{{ $t('eventos.origem') }}</th>
              <th>{{ $t('eventos.entregas') }}</th>
              <th>{{ $t('eventos.recebido') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="message in data!.nodes" :key="message.id">
              <td class="corta" :title="message.type">{{ message.type }}</td>
              <td class="corta" :title="message.partitionKey ?? ''">{{ message.partitionKey ?? '–' }}</td>
              <td class="corta" :title="message.source">{{ message.source }}</td>
              <td>
                <StatusText v-if="!message.deliveries.length" status="UNROUTED" />
                <div v-for="delivery in message.deliveries" :key="delivery.id">{{ delivery.destination.name }}: <StatusText :status="delivery.status" /></div>
              </td>
              <td>{{ formatMoment(message.createdAt, locale) }}</td>
              <td class="numero"><button type="button" class="link" @click="emit('select', message.id)">{{ $t('eventos.detalhar') }}</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </ListState>
  </section>
</template>
