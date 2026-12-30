<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Session } from '../api.ts';
import { formatMoment } from '../i18n.ts';
import { usePolling } from '../polling.ts';
import { JOB_FILTERS, JOBS, type Job, type Page } from '../queries.ts';
import ListState from './ListState.vue';
import StatusText from './StatusText.vue';
import TabButtons from './TabButtons.vue';

const { session } = defineProps<{ session: Session }>();
const { t, locale } = useI18n();
const filter = ref<keyof typeof JOB_FILTERS>('andamento');
const first = ref(20);
const { data, error } = usePolling(
  () => session.query<{ jobs: Page<Job> }>(JOBS, { status: JOB_FILTERS[filter.value], first: first.value }).then((r) => ({ ...r.jobs, filter: filter.value })),
  () => [filter.value, first.value],
);
// Trocar de aba nao pode mostrar, nem por um instante, as linhas da anterior sob o novo rotulo.
const page = computed(() => (data.value?.filter === filter.value ? data.value : null));
const tabs = computed(() => ({ andamento: t('tarefas.andamento'), falhas: t('tarefas.falhas'), concluidas: t('tarefas.concluidas') }));
const running = computed(() => filter.value === 'andamento');
const moment = (value: string | null) => formatMoment(value, locale.value);
</script>
<template>
  <section>
    <div class="cabecalho">
      <h2>{{ $t('tarefas.titulo') }}</h2>
      <TabButtons v-model="filter" :options="tabs" :label="$t('tarefas.titulo')" />
    </div>
    <ListState v-model="first" :error="error" :loaded="!!page" :count="page?.nodes.length ?? 0" :more="page?.pageInfo.hasNextPage ?? false" :empty="running ? $t('tarefas.vazioAndamento') : $t('vazio')">
      <div class="tabela">
        <table>
          <thead>
            <tr>
              <th>{{ $t('tarefas.nome') }}</th>
              <th>{{ $t('tarefas.estado') }}</th>
              <th>{{ $t('tarefas.progresso') }}</th>
              <th class="numero">{{ $t('tarefas.lotes') }}</th>
              <th>{{ $t('tarefas.inicio') }}</th>
              <th>{{ running ? $t('tarefas.previsao') : $t('tarefas.fim') }}</th>
              <th v-if="filter === 'falhas'">{{ $t('tarefas.erro') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="job in page!.nodes" :key="job.id">
              <td class="corta" :title="`${job.definition}\n${job.id}`">{{ job.definition }}</td>
              <td><StatusText :status="job.status" /></td>
              <td>
                <div class="barra"><progress max="100" :value="job.percent" :aria-label="job.definition" />{{ job.percent }}%</div>
              </td>
              <td class="numero">
                {{ $n(job.chunks.done) }}/{{ $n(job.chunks.total) }}
                <span v-if="job.chunks.failed" class="aviso">({{ $t('tarefas.comFalha', { n: $n(job.chunks.failed) }) }})</span>
              </td>
              <td>{{ moment(job.startedAt) }}</td>
              <td>{{ moment(running ? job.estimatedEndAt : job.finishedAt) }}</td>
              <td v-if="filter === 'falhas'" class="corta" :title="job.error ?? ''">{{ job.error ?? '–' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </ListState>
  </section>
</template>
