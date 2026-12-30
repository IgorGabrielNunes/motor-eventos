import { runEntrypoint } from './bootstrap.js';
import { createApi } from './api.app.js';

await runEntrypoint('api', async (runtime) => {
  const { app, checks } = await createApi(runtime);
  await app.listen(runtime.env.PORT, runtime.env.HOST);
  return { app, checks };
});
