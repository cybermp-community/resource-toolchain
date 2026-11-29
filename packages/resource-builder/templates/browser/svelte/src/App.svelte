<script lang="ts">
  import { onMount } from 'svelte';

  let message = 'CEF page ready';

  // The client sends the REDscript result through `mp.events.emitCef`.
  const onMessage = (text: string) => {
    message = text;
  };

  onMount(() => {
    mp.events.on('gamemode:sendToCef', onMessage);
    return () => mp.events.off('gamemode:sendToCef', onMessage);
  });
</script>

<div class="hud">
  <h1>__BROWSER_PACKAGE_NAME__</h1>
  <p>{message}</p>
</div>
