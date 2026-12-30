<script setup lang="ts">
import { ref } from 'vue';
import { ApiError, openSession, type Session } from '../api.ts';
import mascote from '../assets/mascote.png';

const emit = defineEmits<{ open: [session: Session] }>();
const id = ref('');
const secret = ref('');
const busy = ref(false);
const failure = ref<string | null>(null);

async function submit(): Promise<void> {
  busy.value = true;
  failure.value = null;
  try {
    emit('open', await openSession(id.value.trim(), secret.value.trim()));
  } catch (err) {
    failure.value = err instanceof ApiError ? err.code : 'erro';
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <main class="login">
    <img :src="mascote" alt="" width="160" height="160" />
    <form @submit.prevent="submit">
      <h2>{{ $t('login.titulo') }}</h2>
      <label>{{ $t('login.id') }}<input v-model="id" class="campo" autocomplete="username" spellcheck="false" required /></label>
      <label>{{ $t('login.secret') }}<input v-model="secret" class="campo" type="password" autocomplete="current-password" required /></label>
      <p v-if="failure" class="aviso" role="alert">{{ $t(`falha.${failure}`) }}</p>
      <button class="principal" :disabled="busy || !id || !secret">{{ $t('login.entrar') }}</button>
      <p class="secundario">{{ $t('login.aviso') }}</p>
    </form>
  </main>
</template>
