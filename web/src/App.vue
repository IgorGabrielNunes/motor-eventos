<script setup lang="ts">
import { shallowRef, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Session } from './api.ts';
import logo from './assets/logo.png';
import LoginForm from './components/LoginForm.vue';
import MonitorView from './components/MonitorView.vue';
import type { Counter } from './queries.ts';
import { LOCALES } from './i18n.ts';

const { t, locale } = useI18n();
const session = shallowRef<Session | null>(null);
const counters = shallowRef<Counter[]>([]);
const close = () => {
  session.value = null;
  counters.value = [];
};
watchEffect(() => {
  document.documentElement.lang = locale.value;
  document.title = t('titulo');
});
</script>
<template>
  <header class="topo">
    <div class="largura">
      <img :src="logo" alt="Aliare | Solution ERP" width="630" height="108" />
      <h1>{{ $t('titulo') }}</h1>
      <dl v-if="counters.length" class="contadores">
        <div v-for="item in counters" :key="item.key">
          <dt>{{ $t(`contador.${item.key}`) }}</dt>
          <dd>{{ $t(`contador.${item.key}Valor`, { n: item.text }, item.count) }}</dd>
        </div>
      </dl>
    </div>
  </header>
  <MonitorView v-if="session" :session="session" @expired="close" @counters="counters = $event" />
  <LoginForm v-else @open="session = $event" />
  <footer class="largura">
    <div class="rodape secundario">
      <label>{{ $t('idioma') }}
        <select v-model="locale" class="campo">
          <option v-for="(name, code) in LOCALES" :key="code" :value="code">{{ name }}</option>
        </select>
      </label>
      <button v-if="session" type="button" class="link" @click="close">{{ $t('sair') }}</button>
    </div>
  </footer>
</template>
