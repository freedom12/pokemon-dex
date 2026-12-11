// ─── 顶点属性的名字：解码器写出什么，着色器读什么 ──────────────────────────────
//
// 名字是三处共用的同一个契约：
//   1. 解码器把顶点数据写进 bin 时用它命名（`builder/modelBuilder`）
//   2. 渲染器建 BufferGeometry 时用它挂属性、给缺的通道补默认值（`renderer/modelRuntime`）
//   3. Unity 编译出来的着色器按 `in_*` 声明输入，`shaderPatcher` 把它们改名成 `a_*` 注入蒙皮
//
// 以前这套名字以字符串字面量散在三个文件里，改一个通道要同时记住三处；现在只有一个地方写。

/** 几何体上挂的属性名（也是打过补丁的着色器读的那个变量名） */
export const ATTRIBUTE = {
  position: 'a_POSITION0',
  normal: 'a_NORMAL0',
  tangent: 'a_TANGENT0',
  color: 'in_COLOR0',
  /** 蒙皮的骨骼索引 / 权重：Unity 的着色器没有这两个输入，由 shaderPatcher 注入 */
  skinIndex: 'a_skinIndex',
  skinWeight: 'a_skinWeight',
  /** 第 n 套 UV；着色器只声明用得到的那几套 */
  texcoord: (set: number) => `in_TEXCOORD${set}`,
} as const

/**
 * Unity 编译出来的着色器里这些输入的名字。`shaderPatcher.injectSkinning` 把 `in_POSITION0` 这样的
 * 声明改成 `in vec4 a_POSITION0; vec4 in_POSITION0;`——也就是几何体用的名字加 `a_`，并留下原来那个名字当变量。
 */
export const UNITY_INPUT = {
  position: 'in_POSITION0',
  normal: 'in_NORMAL0',
  tangent: 'in_TANGENT0',
} as const

/** 着色器声明输入的三种（位置 / 法线 / 切线），`shaderPatcher` 按这个顺序注入 */
export const UNITY_INPUT_NAMES = Object.values(UNITY_INPUT)

/** 着色器补丁给几何体属性起的名字：`in_POSITION0` → `a_POSITION0` */
export function attributeNameOf(unityInput: string): string {
  return `a_${unityInput.replace(/^in_/, '')}`
}
