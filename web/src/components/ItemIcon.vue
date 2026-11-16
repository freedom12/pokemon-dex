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
import { itemTmpIconUrls } from '../utils/iconFallback'

const FALLBACK = import.meta.env.BASE_URL + 'img/fallback-item.png'

const props = defineProps({
  src: { type: String, default: '' },
  alt: { type: String, default: '' },
  size: { type: Number, default: 32 },
})

const candidates = ref<string[]>([])
const currentIndex = ref(0)
const currentSrc = computed(() => candidates.value[currentIndex.value] || FALLBACK)

function buildCandidates() {
  const list: string[] = []
  const add = (url: string) => {
    if (!url || list.includes(url)) return
    list.push(url)
  }
  add(props.src)
  for (const tmp of itemTmpIconUrls(props.src)) add(tmp)
  add(FALLBACK)
  candidates.value = list
  currentIndex.value = 0
}

watch(() => props.src, buildCandidates, { immediate: true })

function onError() {
  if (currentIndex.value < candidates.value.length - 1) {
    currentIndex.value++
  }
}

const imgStyle = computed((): CSSProperties => ({
  width: props.size + 'px',
  height: props.size + 'px',
  objectFit: 'contain',
  verticalAlign: 'middle',
}))
</script>
