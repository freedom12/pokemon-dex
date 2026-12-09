<template>
  <canvas ref="canvasRef" class="texture-thumb" :width="texture.width" :height="texture.height"></canvas>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { ModelTextureInfo } from '../model3d'

const props = defineProps<{ texture: ModelTextureInfo }>()
const canvasRef = ref<HTMLCanvasElement | null>(null)

// the pixels come in GPU storage order, bottom row first: the canvas wants the top row first
onMounted(() => {
  const { width: w, height: h, rgba } = props.texture
  const flipped = new Uint8ClampedArray(rgba.length)
  const row = w * 4
  for (let y = 0; y < h; y++) flipped.set(rgba.subarray((h - 1 - y) * row, (h - y) * row), y * row)
  canvasRef.value?.getContext('2d')?.putImageData(new ImageData(flipped, w, h), 0, 0)
})
</script>

<style scoped>
.texture-thumb {
  display: block;
  max-width: 100%;
  max-height: 100%;
  image-rendering: pixelated;
}
</style>
