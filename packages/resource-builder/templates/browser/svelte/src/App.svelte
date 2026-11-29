<script lang="ts">
  import { onMount } from 'svelte';
  import { onCefMessage } from './bridge';

  let message = 'CEF page ready';

  // The client sends the REDscript result through `mp.events.emitCef`.
  const onMessage = (text: string) => {
    message = text;
  };

  // The bridge is absent under `vite`/`vite preview`; the no-op unsubscribe
  // keeps the starter content on screen there.
  onMount(() => {
    const unsubscribe = onCefMessage(onMessage);
    return () => unsubscribe();
  });
</script>

<div class="hud">
  <h1>__BROWSER_PACKAGE_NAME__</h1>
  <p>{message}</p>
</div>
