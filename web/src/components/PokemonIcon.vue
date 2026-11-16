<template>
  <img
    :src="currentSrc"
    :alt="alt"
    :style="imgStyle"
    loading="lazy"
    @error="onError"
  />
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import type { CSSProperties } from 'vue'
import { pokemonTmpIconUrls } from '../utils/iconFallback'

const FALLBACK = import.meta.env.BASE_URL + 'img/fallback-pokemon.png'

/** 根据显示尺寸选择合适的图标资源：<=64px 用 pokei（64px），>64px 用 pokei128 */
function adaptIconUrl(url: string, size: number): string {
  if (size <= 64 && url.includes('/pokei128/')) {
    return url.replace('/pokei128/', '/pokei/')
  }
  return url
}

const props = defineProps({
  src: { type: String, default: '' },
  fallbackSrc: { type: String, default: '' },
  alt: { type: String, default: '' },
  size: { type: Number, default: 128 },
})

const candidates = ref<string[]>([])
const currentIndex = ref(0)
const currentSrc = computed(() => candidates.value[currentIndex.value] || FALLBACK)

function buildCandidates() {
  const list: string[] = []
  const add = (url: string) => {
    if (!url) return
    const adapted = adaptIconUrl(url, props.size)
    if (!list.includes(adapted)) list.push(adapted)
    for (const tmp of pokemonTmpIconUrls(url)) {
      if (!list.includes(tmp)) list.push(tmp)
    }
  }
  add(props.src)
  add(props.fallbackSrc)
  if (!list.includes(FALLBACK)) list.push(FALLBACK)
  candidates.value = list
  currentIndex.value = 0
}

watch(() => [props.src, props.fallbackSrc, props.size] as const, buildCandidates, {
  immediate: true,
})

function onError() {
  if (currentIndex.value < candidates.value.length - 1) {
    currentIndex.value++
  }
}

const imgStyle = computed((): CSSProperties => ({
  width: props.size + 'px',
  height: props.size + 'px',
  objectFit: 'contain',
  imageRendering: 'pixelated',
}))
</script>
