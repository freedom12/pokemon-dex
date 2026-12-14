<template>
  <div class="dev-side-body dev-tex">
    <div class="dev-tex-scroll">
      <div v-if="textures.length" class="dev-texture-grid">
        <button
          v-for="(t, i) in textures"
          :key="i + ':' + t.name"
          type="button"
          class="dev-texture"
          :class="{ active: i === textureIndex }"
          @click="emit('select-texture', i)"
        >
          <span class="dev-texture-img">
            <ModelTextureThumb :texture="t" />
          </span>
          <span class="dev-texture-name" :title="t.name">{{ t.name }}</span>
          <span v-if="t.usedBy.length" class="dev-texture-use" :title="t.usedBy.join('\n')">{{ t.usedBy.length }} 处引用</span>
        </button>
      </div>
      <div v-else class="dev-message">
        {{ pending ? '加载中...' : loadFailure || (hasPreview ? '这个模型没有贴图' : '选择一只宝可梦') }}
      </div>
    </div>
    <div class="dev-uv">
      <TextureInspector :texture="texture" :edges="edges" />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { ModelTextureInfo } from '../model3d'
import ModelTextureThumb from './ModelTextureThumb.vue'
import TextureInspector from './TextureInspector.vue'

/**
 * 贴图页：上面是按名称排的贴图网格（缩略图、名称、被几处引用），下面是选中贴图的 UV 窗口。
 * 选中哪一张、UV 跟着哪一帧刷新都由 DevModel 决定，这里只显示并请求切换。
 */
defineProps<{
  /** 按名称排好的贴图 */
  textures: ModelTextureInfo[]
  /** 选中贴图的下标；-1 是没有 */
  textureIndex: number
  /** 模型还在加载（空态文案据此区分"加载中"和"没有贴图") */
  pending: boolean
  /** 加载失败的原因；有它在时空态显示它 */
  loadFailure: string
  /** 已经选中一只模型 */
  hasPreview: boolean
  /** UV 窗口里画的那张 */
  texture: ModelTextureInfo | null
  /** 它的 UV 边（每条四个数） */
  edges: Float32Array | null
}>()

const emit = defineEmits<{
  /** 点了一张贴图 */
  'select-texture': [index: number]
}>()
</script>

<style scoped>
/* 两端都带类名：根节点同时有 DevModel 的 .dev-side-body，这样 padding / overflow 稳定压过它 */
.dev-side-body.dev-tex {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}

.dev-tex-scroll {
  flex: 0 1 auto;
  min-height: 0;
  max-height: 38%;
  overflow: auto;
  padding: 10px 12px;
}

.dev-uv {
  flex: 1 1 auto;
  min-height: 220px;
  border-top: 1px solid var(--border);
}

/* 预览窗口铺满剩下的高度（组件自己按容器尺寸画） */
.dev-uv :deep(.tex-inspector) {
  height: 100%;
  border: 0;
  border-radius: 0;
}

.dev-texture-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(108px, 1fr));
  gap: 8px;
}

.dev-texture {
  display: block;
  min-width: 0;
  padding: 4px;
  border: 2px solid transparent;
  border-radius: 8px;
  background: none;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.15s var(--ease-out),
    background-color 0.15s var(--ease-out);
}

.dev-texture:hover {
  background: rgba(var(--accent-rgb), 0.08);
}

.dev-texture.active {
  border-color: var(--accent);
}

/* 棋盘格衬出贴图的透明部分；高度随视口收缩，矮屏上一行卡片也放得下 */
.dev-texture-img {
  display: flex;
  align-items: center;
  justify-content: center;
  height: clamp(56px, 8vh, 88px);
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: repeating-conic-gradient(#2a3650 0% 25%, #1e293f 0% 50%) 0 0 / 16px 16px;
}

.dev-texture-name {
  display: block;
  margin-top: 4px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dev-texture-use {
  display: block;
  color: var(--text2);
  font-size: 10px;
}

@media (max-width: 1200px) {
  .dev-uv {
    flex: 1 1 auto;
    min-height: 260px;
  }

  .dev-tex-scroll {
    max-height: 50%;
  }
}
</style>