<script setup lang="ts">
import { PROBLEMS } from '../queries.ts';
const { status, group = 'estado' } = defineProps<{ status: string; group?: 'estado' | 'circuito' }>();
</script>
<template>
  <span :class="{ aviso: PROBLEMS.has(status) }">{{ $t(`${group}.${status}`) }}</span>
</template>
