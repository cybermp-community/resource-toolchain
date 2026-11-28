<template>
  <div class="hud">
    <h1>__PROJECT_NAME__</h1>
    <p>{{ message }}</p>
  </div>
</template>

<script setup lang="ts">
const message = 'CEF page ready';
</script>

<style scoped>
.hud {
  position: fixed;
  bottom: 24px;
  left: 24px;
  padding: 16px 20px;
  color: #fff;
  background: rgba(0, 0, 0, 0.65);
  border-left: 4px solid #fcee0a;
  border-radius: 4px;
  font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
  user-select: none;
  z-index: 9999;
}

h1 {
  margin: 0 0 4px;
  color: #fcee0a;
  font-size: 24px;
  letter-spacing: 1px;
  text-transform: uppercase;
}

p {
  margin: 0;
  font-size: 14px;
  opacity: 0.85;
}
</style>
