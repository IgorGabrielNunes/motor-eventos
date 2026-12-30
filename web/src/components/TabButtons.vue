<script setup lang="ts" generic="T extends string">
defineProps<{ options: Record<T, string>; label: string }>();
const selected = defineModel<T>({ required: true });
</script>
<template>
  <div class="abas" role="group" :aria-label="label">
    <button v-for="(text, key) in options" :key="key" type="button" :aria-pressed="selected === key" @click="selected = key as T">{{ text }}</button>
  </div>
</template>
