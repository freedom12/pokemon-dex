// ─── Unity 资产反序列化的中间类型
//
// 只和解码器有关：UnityFS 容器、序列化文件的类型树、对象引用。页面与渲染器不该看见这些。

export interface UnityBundleNode {
  off: number
  size: number
  f: number
  path: string
}

export interface UnityBundle {
  files: Record<string, Uint8Array>
  nodes: UnityBundleNode[]
}

export interface TypeTreeNode {
  version: number
  level: number
  flags: number
  typeOff: number
  nameOff: number
  size: number
  index: number
  meta: number
  type: string
  name: string
  children: TypeTreeNode[]
}

export interface SerializedTypeInfo {
  classID: number
  scriptTypeIndex: number
  nodes?: TypeTreeNode
}

export interface UnityPPtr {
  m_FileID?: number
  m_PathID?: bigint | number
}
