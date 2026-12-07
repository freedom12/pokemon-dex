<template>
  <nav class="detail-nav" aria-label="上一个与下一个">
    <button
      type="button"
      class="detail-nav-btn"
      :disabled="!prev"
      :title="prev ? `上一个：${label(prev)}` : '已经是第一个'"
      @click="go(prev)"
    >
      <span class="detail-nav-arrow">‹</span>
      <PokemonIcon v-if="prev" :src="prev.icon" :alt="prev.name" :size="36" />
      <span class="detail-nav-text">
        <span class="detail-nav-hint">上一个</span>
        <span v-if="prev" class="detail-nav-name">{{ label(prev) }}</span>
      </span>
    </button>
    <button
      type="button"
      class="detail-nav-btn next"
      :disabled="!next"
      :title="next ? `下一个：${label(next)}` : '已经是最后一个'"
      @click="go(next)"
    >
      <span class="detail-nav-arrow">›</span>
      <PokemonIcon v-if="next" :src="next.icon" :alt="next.name" :size="36" />
      <span class="detail-nav-text">
        <span class="detail-nav-hint">下一个</span>
        <span v-if="next" class="detail-nav-name">{{ label(next) }}</span>
      </span>
    </button>
  </nav>
</template>

<script setup lang="ts">
import PokemonIcon from './PokemonIcon.vue'
import type { Pokemon } from '../types'

defineProps<{
  prev: Pokemon | null
  next: Pokemon | null
}>()

const emit = defineEmits<{ select: [pokemon: Pokemon] }>()

function label(p: Pokemon): string {
  return `No.${String(p.dexNum).padStart(4, '0')} ${p.name}${p.form ? `（${p.form}）` : ''}`
}

function go(p: Pokemon | null) {
  if (p) emit('select', p)
}
</script>

<style scoped>
.detail-nav {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding-top: 12px;
}

.detail-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 190px;
  max-width: 46%;
  padding: 8px 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--card);
  color: var(--text);
  font-family: var(--font-body);
  cursor: pointer;
  transition:
    border-color 0.3s var(--ease-out),
    background 0.3s var(--ease-out),
    box-shadow 0.3s var(--ease-out),
    transform 0.3s var(--ease-spring);
}

.detail-nav-btn:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--card-hover);
  transform: translateY(-2px);
  box-shadow: var(--shadow-sm);
}

.detail-nav-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.detail-nav-btn.next {
  flex-direction: row-reverse;
}

.detail-nav-arrow {
  font-size: 24px;
  line-height: 1;
  color: var(--accent);
}

.detail-nav-text {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  line-height: 1.3;
}

.detail-nav-btn.next .detail-nav-text {
  align-items: flex-end;
}

.detail-nav-hint {
  font-size: 11px;
  color: var(--text2);
}

.detail-nav-name {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 700;
}

@media (max-width: 800px) {
  .detail-nav-btn {
    flex: 1;
    min-width: 0;
    max-width: none;
    gap: 6px;
    padding: 6px 10px;
  }
}
</style>
