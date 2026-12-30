<script setup lang="ts">
/** O que aparece no lugar da tabela, e o rodape de paginacao quando ha linhas. */
defineProps<{ error: string | null; loaded: boolean; count: number; more: boolean; empty: string }>();
const first = defineModel<number>({ required: true });
</script>
<template>
  <!-- Falha de rede ja aparece na faixa do topo. -->
  <p v-if="error && error !== 'sem-conexao'" class="vazio aviso" role="alert">{{ $te(`falha.${error}`) ? $t(`falha.${error}`) : $t('falha.erro') }}</p>
  <p v-else-if="!loaded" class="vazio">{{ $t('carregando') }}</p>
  <p v-else-if="!count" class="vazio">{{ empty }}</p>
  <template v-else>
    <slot />
    <p v-if="more" class="secundario mais">
      <button v-if="first < 100" type="button" class="link" @click="first = 100">{{ $t('maisItens') }}</button>
      <template v-else>{{ $t('limite', { n: count }) }}</template>
    </p>
  </template>
</template>
