import { onMounted, onUnmounted, ref, shallowRef, watch, type Ref } from 'vue';
import { ApiError } from './api.ts';

const INTERVAL_MS = 5_000;

export type Polled<T> = { data: Ref<T | null>; error: Ref<string | null>; updatedAt: Ref<number>; refresh: () => Promise<void> };

/** Consulta a cada 5 s enquanto a aba esta visivel. Em erro, mantem o ultimo dado e informa o codigo. */
export function usePolling<T>(load: () => Promise<T>, triggers: () => unknown = () => null): Polled<T> {
  const data = shallowRef<T | null>(null) as Ref<T | null>;
  const error = ref<string | null>(null);
  const updatedAt = ref(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  const refresh = async (): Promise<void> => {
    const current = ++generation;
    clearTimeout(timer);
    try {
      const result = await load();
      if (current !== generation) return; // filtro mudou durante a consulta: a resposta antiga nao vale
      data.value = result;
      error.value = null;
      updatedAt.value = Date.now();
    } catch (err) {
      if (current !== generation) return;
      error.value = err instanceof ApiError ? err.code : 'erro';
    }
    if (!document.hidden) timer = setTimeout(() => void refresh(), INTERVAL_MS);
  };
  const onVisibility = () => (document.hidden ? clearTimeout(timer) : void refresh());
  watch(triggers, () => void refresh());
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibility);
    void refresh();
  });
  onUnmounted(() => {
    generation = Number.NaN; // nunca igual: descarta a resposta que ainda chegar
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  });
  return { data, error, updatedAt, refresh };
}
