# 渲染模块（`web/src/model3d`）重构评审

> 范围：`web/src/model3d` 全部 44 个 ts 文件（约 10 850 行，不含测试）以及它面向的视图层
> （`PokemonModelViewer.vue`、`PokemonLineup.vue`、`DevModel.vue`、`DevSize.vue`、`ModelViewGizmo/ProgressBar/TextureInspector`）。
> 评审原则按需求：**不按重复度提取，而按"关系是否捋顺、外人是否好上手、抽象是否落在正确的层"来判**。
> 每条结论后面都给了可以自己去核对的 `file:line`。文末 `§7` 明确列出"看起来像问题但不该动"的地方。

---

## 0. 结论摘要

这模块的质量在"意图"层面很高：几乎每个不显然的决定旁边都写了为什么（哪一版 Unity 行为、哪次实测数字、哪一天并排看过）。
真正的问题不在实现质量，而在 **五个概念没有主人**。没有主人的概念不会消失，只会被每个使用点重新实现一遍，然后各自漂移：

| # | 没有主人的概念 | 现在的表现 | 后果 |
|---|---|---|---|
| C1 | **"加载一个模型"** | catalog → shaderLib → buildModel 的三步协议散在 `catalog.ts` / `config.ts` / `builder` / 三个调用点 | 三份实现语义不同（主线程 vs worker vs Node 脚本），新增使用点必然再抄一遍 |
| C2 | **"渲染表面的不变量"** | 两个宿主（`ModelViewerEngine`、`LineupScene`）各自构造 renderer/循环/resize/环境/透明排序 | 第三个宿主（导出脚本、未来的对比页）必然写错某一条；这类不变量没有类型保护 |
| C3 | **"一次绘制前要上传什么"** | 编码成 `mesh.onBeforeRender` 的闭包 | 增强渲染的替身网格只能**复制这个闭包**并替换 scene/camera 参数（`createStandIn`） |
| C4 | **"把模型放进场景"** | `engine.mountBuiltModel` / `row.show` / `balls.mount` 三份，语义已经分叉 | 精灵球没有 playClip、row 多一层 scale/group、engine 多一层 bounds/view |
| C5 | **"模型事实（不是运行时）"** | 动作表、默认动作、表情通道、地面剪切挂在运行时控制器上 | `measureModel` 为了查一个 clip 名要造一整套骨骼+mixer（`createPoseRig`）；脚本、worker、UI 各有一份查法 |

另外两类**层间协议**是隐式的字符串约定，编译器帮不上忙：着色器补丁锚点（`vs_TEXCOORD3`、`in_NORMAL0`、`SV_Target0`）和顶点属性名（`a_POSITION0`/`in_TEXCOORD{i}`/`a_skinIndex`）。它们不是 bug，但是**唯一一处"改 A 必须记得改 B"没有任何线索的地方**。

最后一类是**公共面失控**：`index.ts` 全量再导出 15 个模块（`types.ts` 一层里装着 Unity 反序列化 DTO、解码产物、viewer API 三种变更理由完全不同的东西），而真正的消费者只用 5 个值；Node 脚本因为这个 barrel 会把 three/DOM 拉进来，只好反过来深路径 import。**"模块对外是什么"目前没有答案，于是每个新使用点自己挑一个入口深度。**

重构的正确目标不是"更少代码"，而是：
1. 上面 5 个概念各有一个类/函数作为唯一入口；
2. 不变量（渲染器配置、透明排序、上传协议、扩展生命周期）由拥有者执行，而不是由调用方记得；
3. 公共面按"谁会用它"分层：浏览器查看器 / 解码器（worker、Node）/ 数据类型。

---

## 1. 现状：实际分层与横向穿透

### 1.1 目录（现状）

```
model3d/
├─ config.ts            部署默认地址 + URL 拼装 + fetchBinary
├─ catalog.ts           baseUrl → 三个缓存的 Promise（catalog / name→entry / ShaderLib）
├─ types.ts             ①Unity 反序列化 DTO ②解码产物 DTO ③viewer 公共 API   ← 三种稳定性混装
├─ index.ts             export * from './types' + 再导出 14 个内部件
├─ unity/               binaryReader · bundle · serializedFile(AssetEnv) · typeTree · commonStrings
├─ texture/astc.ts      ASTC → RGBA
├─ builder/             modelBuilder(750 行单函数) · clipDecoder · meshDecoder · math · shaderLib
├─ renderer/            modelRuntime(mount+上传+UV查询) · modelViewerEngine · animationController
│                       materialFactory · shaderPatcher · propertyBlock · shaderProperty
│                       renderPriority · sceneLight · homeViewerFraming
├─ enhance/             enhancedRender · enhancedShader(补丁) · passShaders · shadowMap · groundShadow
└─ lineup/              lineupScene · row · balls · track · dolly · frame · layout · gridRoom
                        floorLabel · roarClock · modelSource(worker 池) · buildWorker · measureModel · bounds
```

### 1.2 依赖方向里的横向穿透

沿着"谁调用谁"看，纵向是清楚的：`builder → renderer → host`。穿透出在这几处：

1. **`measureModel`（lineup）依赖 `renderer/modelRuntime` 造运行时**（`lineup/measureModel.ts:24` `createPoseRig(built)`）——它只想要"哪个 clip 是吼叫""待机动作多大"，却必须把 three 的骨骼、clip、mixer 全建起来。这层依赖的方向是反的：**模型事实属于数据层，不属于渲染层**。
2. **`enhance` 依赖 `renderer/modelRuntime` 的闭包行为**（`enhance/enhancedRender.ts:553-556` 把 `mesh.onBeforeRender` 搬到替身网格上，并替换 scene 参数）——两个平行的效果层模块之间通过一个 mesh 回调互相认识。
3. **`builder` 依赖 `catalog`/`config` 的网络细节**（`builder/modelBuilder.ts:188` 自己 `fetchBinary`），因此"解码"无法在 Node/测试里独立存在，脚本只能在 `scripts/build-model-bounds.ts:35-39` 把 `globalThis.fetch` 换成读磁盘。
4. **`ShaderLib` 同时是"着色器库"和"材质策略仓库"**（`builder/shaderLib.ts:29-38` `SKIP_PASSES`、`:159-194` `pickShaderVariant`、`:48-57` `parseQueueTag`）——材质编译规则住在名字叫"着色器"的文件里。
5. **`lineup` 绕过 `ViewerExtension` 直接驱动 `EnhancedRender`**（`lineup/lineupScene.ts:22` import、`:344` 手工拼 `beforeFrame` 参数），说明这个扩展接口**自己的第二个使用点都不愿意用它**。

---

## 2. 值得重构的地方（按"关系"分类）

### R1 · "加载一个模型"没有归宿（最高收益，风险最低）

**证据**

- 引擎：`renderer/modelViewerEngine.ts:228-242`
  `findCatalogModel` → `loadSharedShaderLib` → `buildModel(entry, getBundlesBaseUrl(baseUrl), shaderLib, abort.signal)`。
- worker：`lineup/buildWorker.ts:27-31` 同样三步，连错误文案 `Model "..." was not found in remote catalog` 都抄了一份。
- Node 脚本：`scripts/build-model-bounds.ts:64-71` 绕开 `loadSharedShaderLib`，自己 `ShaderLib.load`，又自己建 name→entry map（`:46`）替代已有的 `getCatalogModelMap`。
- 三处的**缓存语义各不相同**：引擎每次换模型都重新 `buildModel`（无缓存）；worker 池按名字去重（`lineup/modelSource.ts:72-88`）；脚本一次跑完。
- 三处的**取消语义各不相同**：引擎用 `loadToken` 计数器（`:222`、`:229`、`:235`、`:239` 每步检查一次）；worker 用 `AbortController`；而 `buildModel` 只把 signal 传给 fetch（`:188`），100–700 ms 的解码从不响应取消。

**为什么这是关系问题**：`entry` 来自 catalog、`bundlesBaseUrl` 来自 config、`lib` 来自 catalog、`buildModel` 在 builder —— "用名字拿到一个 BuiltModel" 这个用例被摊在四个模块里，没有任何一个模块声明顺序、错误文案、取消点和缓存。`buildModel` 的签名 `(entry, url, lib, signal)` 把四种不同生命周期的东西（目录 DTO / URL 前缀 / 有副作用的共享缓存 / 只作用于第一步的信号）并列成参数，调用者无从知道哪一个是必需的。

**目标形状**

```ts
// model3d/assets/transport.ts —— 唯一"取字节"的地方，可注入
export interface AssetTransport {
  fetchBinary(url: string, signal?: AbortSignal): Promise<Uint8Array>
}

// model3d/assets/library.ts —— 一个 endpoint 一个实例，取代 catalog.ts + 三处协议
export class ModelLibrary {
  constructor(options: { baseUrl?: string; transport?: AssetTransport })
  catalog(): Promise<ModelCatalog>
  entry(name: string): Promise<CatalogModelEntry | null>
  shaders(): Promise<ShaderLib>
  /** 用名字加载；同名在飞共用一个 Promise；缓存可配置 */
  load(name: string, options?: { signal?: AbortSignal }): Promise<BuiltModel>
  invalidate(name?: string): void
}
```

配套把 `buildModel(entry, url, lib, signal)` 收紧成 `buildModel(entry, { bundles: string; shaders: ShaderLib; signal?: AbortSignal })`，跨线程 variant 只传本模型用到的（见 R7）。

**收益**：三个调用点各自缩成一行；Node 脚本改成注入 `readFileSync` 的 transport，不再 patch 全局；`config.ts` 只剩默认常量。
**风险**：低——所有改动都是删代码，行为可以逐项对照。

---

### R2 · 渲染表面的不变量没有主人（第二个宿主已经在重复，第三个必然写错）

**证据**

`new THREE.WebGLRenderer` 出现两次（`renderer/modelViewerEngine.ts:148`、`lineup/lineupScene.ts:104`），每次还带着同一组不可省的配置：

| 不变量 | 引擎 | 队伍场景 |
|---|---|---|
| `THREE.ColorManagement.enabled = false`（Unity 着色器自编码 sRGB） | `modelViewerEngine.ts:135` | `lineupScene.ts:94` |
| WebGL2 上下文（alpha:false, antialias, stencil, preserveDrawingBuffer） | `:138-146` | `:95-103` |
| `outputColorSpace = LinearSRGBColorSpace` | `:156` | `:112` |
| 清屏色 | `:157` | `:113` |
| `new ModelEnvironment()` + `light.time += dt` | `:97`、`:701` | `:68`、`:308` |
| `new THREE.Timer()` + rAF 循环 | `:99`、`:696-713` | `:73`、`:298-303` |
| `ResizeObserver` → resize | `:194`、`:200-209` | `:142`、`:439-448` |
| `scene.onBeforeRender` 里 `updateTransparentOrder` + `setTransparentSort` | `:185-188` | `:118-123` |

**为什么这是关系问题**：这八条不是"重复代码"，是**同一个不变量有八个执行点**。`stencil: true` 是火焰/烟雾模板通道要的；`preserveDrawingBuffer` 是截图要的；`ColorManagement.enabled = false` 一旦漏了不会报错，只会让整个模型偏亮/偏暗；透明排序漏了只会让半透明部件偶尔闪烁。这些都是"下一个人不会知道"的知识，而它们的正确位置应该是一个对象，而不是两份构造函数的注释。

**目标形状**

```ts
// model3d/host/renderSurface.ts
export interface RenderSurfaceOptions {
  canvas: HTMLCanvasElement
  backgroundColor?: string
  /** 默认跟父元素尺寸走；导出/离线渲染可关掉自己 setSize */
  autoResize?: boolean
}

export class RenderSurface {
  readonly renderer: THREE.WebGLRenderer
  readonly scene: THREE.Scene
  readonly environment: ModelEnvironment
  /** 每帧：光时钟 + dt，透明排序，再交给 `draw` */
  start(draw: (dt: number) => void): void
  stop(): void
  /** 导出视频：停掉自己的 rAF，由外部按固定步长推 */
  setManual(on: boolean): void
  step(dt: number, draw: boolean): void
  onResize(fn: (width: number, height: number) => void): () => void
  /** Unity 式透明排序：宿主只登记一次"现在场上是谁" */
  trackModels(models: () => Iterable<MountedModel>): void
  dispose(): void
}
```

有了它，两个宿主各自只剩**自己真正独有的部分**：

- `ModelViewerEngine` = surface + OrbitControls + 取景/视角过渡（`framing`/`placeView`/`advanceGlide`）+ 当前模型槽 + 面向 UI 的 API；
- `LineupScene` = surface + `room` + `row` + `dolly`/`track` + `floorLabel` + 进度事件。

**收益**：新宿主（导出脚本、未来的多页对比）不必再理解八条不变量；`LineupScene` 里那两处以 `any` 方式存在的差异（`scene.onBeforeRender` 的签名 `() => {}` vs `(_r,_s,cam) => {}`）自然消失。
**风险**：低到中——纯机械搬迁 + 一处统一；但 `trackModels` 的引入会改 `updateTransparentOrder` 的调用位置，必须手测半透明特效（火焰、烟雾、霜奶仙糖饰）。

---

### R3 · 每次绘制前的上传是"闭包"而不是"协议"（这一条决定了效果层能不能干净）

**证据**

- 上传逻辑写在 `renderer/modelRuntime.ts:111-166` 的 `uploadDraw(meshObj, renderer, cam, originNode, env)` 里，挂载时被塞进闭包：`:353-355`
  ```ts
  mesh.onBeforeRender = (renderer, _scene, cam) => { uploadDraw(mesh, renderer, cam, originNode, env) }
  ```
- 增强渲染要复用同一套上传，只能**把闭包偷过来**：`enhance/enhancedRender.ts:536-558`
  ```ts
  const upload = mesh.onBeforeRender
  standIn.onBeforeRender = (renderer, _scene, _camera, geometry, drawn, group) => {
    upload.call(mesh, renderer, this.frame?.scene ?? _scene, camera ?? _camera, geometry, drawn, group)
  }
  ```
  它必须伪造 scene（阴影相机画的是 `casterScene`，但上传要用主场景的尺寸/时钟），并且依赖一个隐蔽前提：闭包读的是 `meshObj.material.uniforms`，而此刻 `mesh.material` 已被换成增强材质 —— 于是替身的 uniforms 与主体的 uniforms 是同一对象，才碰巧成立。
- 同一份知识还有第三个读者：`updateTransparentOrder`（`:421-423`）通过 `userData.sort` 读距离，`compareTransparent`（`:429-438`）再读一次；`RuntimeMeshPartUserData`（`animationController.ts:26-33`）就是这个隐式协议的"类型"。

**为什么这是关系问题**："任何一个通道要画这个部件时，先做这几件事"是一条**协议**，现在被表达成一个对象上的回调，于是协议无法被显式调用、无法被替换、无法被测试，只能被复制。复制出来的副本还得靠"闭包动态读 `mesh.material`"这种巧合才能工作——这是最难排查的一类耦合。

**目标形状**

```ts
// model3d/runtime/drawPart.ts
export interface DrawPart {
  readonly object: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>
  readonly geometry: THREE.BufferGeometry
  readonly renderOrder: number
  /** Unity 内建 uniform（相机/光/时钟）、蒙皮开关、property block —— 用这一遍的相机上传 */
  upload(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void
  /** 宿主场景里此刻是否可见（沿父链）—— 替身网格与遮蔽预通道都要 */
  shownIn(stage: THREE.Object3D): boolean
}

export interface MountedModel {
  // …
  parts(): readonly DrawPart[]
}
```

- 主通道：`mesh.onBeforeRender = (r, _s, cam) => part.upload(r, cam)`（一行，协议调用）；
- 增强替身：`standIn.onBeforeRender = (r, _s, cam) => part.upload(r, camera ?? cam)`（不再伪造 scene）；
- 遮蔽预通道的可见性：`part.shownIn(stage)` 取代 `shownIn()` 每帧沿父链遍历（`enhancedRender.ts:181-186`、`:590-592`、`:656-659`）。

**顺带**：`createPoseRig` 里的两处 `as unknown as`（`modelRuntime.ts:463-464`）是因为 `RuntimeMesh` 的类型写的是"可绘制"，而 pose rig 只需要"可摆姿势 + 有几何"。把 `parts` 收窄成 `ReadonlyArray<{ geometry: THREE.BufferGeometry }>`、`boneTex` 允许 `null`（`uploadBones` 已经判空，`animationController.ts:718`），两处断言就能消失——**用类型说真话，而不是断言成另一个类型**。

---

### R4 · "把模型放进场景"没有用例对象（三份实现已经分叉）

**证据**

| 步骤 | `engine.mountBuiltModel`（`modelViewerEngine.ts:251-297`） | `row.show`（`lineup/row.ts:436-458`） | `balls.mount`（`lineup/balls.ts:107-112`） |
|---|---|---|---|
| `mountModel` | ✓ | ✓ | ✓ |
| 加进场景/父组 | `scene.add(model.root)` | `models.add(root)` | `scene.add(root)` |
| 可见性组 | — | `visibilityGroupIndex = entry.group` | — |
| 播默认动作 | `anim.playClip(anim.getDefaultClipIndex())` | 同 | **不播**（停在绑定姿势） |
| 缩放 | — | `root.scale.setScalar(GIGANTAMAX_SCALE)` | 每帧按画面高度设 |
| 预编译 | **无** | `preload(...)` | `preload(...)` |
| 包围盒 | `bounds = anim.sampleClipBounds()` | 用 `measureModel` 的构建期结果 | 用 `LineupModelData.idle` |

差异里至少有两处是**非故意的**：引擎路径不调用 `preload`（首帧会卡一下，缓存里注释说"先交上去"的目的没达到）；精灵球不播动作（如果哪天球的模型带待机动画，它就僵着）。
**为什么这是关系问题**："模型进场景"是一个有前后顺序的用例（量大小 → 挂 → 设组 → 播动作 → 预编译 → 摆位），顺序错了不会报错，只会表现成"某处看起来怪"。三份实现 = 三份顺序知识 = 漂移。

**目标形状**

```ts
// model3d/runtime/modelSlot.ts
export interface MountOptions {
  built: BuiltModel
  env: ModelEnvironment
  /** 加到哪个父节点；默认不挂 */
  parent?: THREE.Object3D
  visibilityGroup?: number
  /** false 时不播动作（精灵球这类静态道具） */
  playDefaultClip?: boolean
  /** 是否立刻把贴图/程序交给 GPU（进画面前的那一下卡顿） */
  preload?: { renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera }
}

export function mountInto(options: MountOptions): MountedModel
```

引擎、`Row`、`Balls` 都只调它；差异收敛成选项，顺序只写一次。

---

### R5 · 着色器补丁的锚点是隐式字符串协议（"改 A 必须改 B"没有线索）

**证据**

链路是：`builder/shaderLib` 抽出 GLSL → `renderer/shaderPatcher.prepareShader` 注入蒙皮/加 centroid/加 sRGB 编码（`:100-110`）→ `enhance/enhancedShader.patchEnhancedShaders` 再**用正则重新解析这份文本**（`enhancedShader.ts:83-98` 的 `WORLD_POSITION`/`WORLD_TO_OBJECT`/`SKINNED_NORMAL`、`:116-168` `patchVertex`、`:278-352` `patchFragment`）。

三方共用的锚点全都是字符串：

- `in_NORMAL0` / `a_*`：由 `shaderPatcher.ts:15` 制造，被 `enhancedShader.ts:86` 消费，被 `modelRuntime.ts:197-221` 当作 BufferAttribute 名，被 `animationController.ts:737-743` 再取一次；
- `centroid out highp vec3 vs_TEXCOORD3`：Unity 编译产物里的世界坐标，是这个补丁唯一的落点；
- `SV_Target0` 与 `shaderPatcher.encodeSrgbOutput` 插入的那一行：增强渲染把高光/遮蔽**插在 sRGB 编码之前**（`enhancedShader.ts:104-105`），依赖 `encodeSrgbOutput` 仍用 `lastIndexOf('return;')` 定位。

**为什么这是关系问题**：这不是"重复字符串"（消重没有意义），而是**契约不可见**。`prepareShader` 的输出对上层有三个隐含承诺（`a_*` 已改名、`in_NORMAL0` 是变量而非 `in`、sRGB 编码在 main 末尾），`patchEnhancedShaders` 依赖全部三个，却没有任何类型、常量或测试声明它们。当前覆盖是"3129 个模型 / 31 个变体 / 23 个受光变体"（`enhancedRender.ts:23-31` 的注释）——这是扫描得来的事实，不是可执行断言。

**目标形状**（不动正则本身，只把契约显式化）

```ts
// renderer/shaderContract.ts
/** prepareShader 之后的文本保证：这些名字存在且含义如注释 */
export const SHADER_ANCHORS = {
  skinnedPosition: 'a_POSITION0',
  skinnedNormal: 'a_NORMAL0',
  worldPositionVarying: 'centroid out highp vec3 vs_TEXCOORD3',
  output: 'SV_Target0',
} as const

export interface PreparedShader extends ShaderVariantData {
  types: Record<string, UniformTypeInfo>
  /** 这一变体是否带补丁需要的全部锚点；缺哪个，为什么 */
  anchors: { worldPosition: boolean; normal: boolean; toonLight: ToonLightKind | null; emission: boolean; srgb: boolean }
}
```

- `prepareShader` 顺手填好 `anchors`；
- `EnhancedRender.build()` 读 `anchors` 决定挂不挂（`enhancedRender.ts:454-481` 现在靠 `patchEnhancedShaders` 返回 null 静默退化）；
- 加一条测试：对 shader 库里每个变体断言 `anchors` 完整度与预期表一致（现在的"扫描结论"就能变成回归测试）。

---

### R6 · 模型"事实"被塞在运行时对象后面

**证据**

- `lineup/measureModel.ts:23-30`：为了知道"基础层里 `ba02_roar01` 是第几个 clip""默认动作是哪个""有没有被地面切掉"，先 `createPoseRig(built)` —— 造骨骼、造 clip、造 mixer（`modelRuntime.ts:452-477`）。
- 同样的查询在别处以不同写法出现：
  - `animationController.getDefaultClipIndex()`（`:282-287`）、`getOrderedAnimations()`（`:253-280`）、`getExpressionChannels()`（`:289-314`）——都是**纯数据问题**；
  - `modelViewerEngine.ts:271` 用 `model.anim.model.materials.some(m => m.shaderName === GROUND_CUT_SHADER)` 判断地面剪切，`measureModel.ts:30` 用 `anim.model.materials.some(...)` 再写一次，`types.ts:39` 导出常量；
  - `PokemonModelViewer.vue` 直接消费 `info.animations` / `info.expressions`（`:398-401`），而它们的语义（`ExpressionChannelInfo.steps`，`types.ts:382-387` 无注释）只能由 UI 猜。
- 表情 "第 i 个图案 = (i−1)/3 秒" 这条游戏知识写在 `animationController.ts:299-302`，被 UI 当 `steps` 数组用（`PokemonModelViewer.vue:191,197,439`）。

**为什么这是关系问题**：**"模型有什么动作、默认是哪个、哪几个是表情、会不会被地面切"是模型数据的事实，和"现在摆在哪一帧"无关**。把它挂在 `ModelAnimationController` 上，导致：
(a) 只有造出运行时才能查询 → worker 里白建一套骨骼；
(b) UI 和脚本各写一份查询；
(c) `GROUND_CUT_SHADER` 这条知识有三个执行点。

**目标形状**

```ts
// model3d/modelFacts.ts —— 纯函数，只吃 ModelData，不依赖 three
export interface ModelFacts {
  clips: AnimationItemInfo[]          // 顺序即 UI 下拉框顺序
  defaultClip: number
  clipOfState(state: string): number   // 'ba02_roar01' → index，没有 -1
  expressions: ExpressionChannelInfo[]
  loopLayer: number
  cutAtGround: boolean
  tris: number
}
export function readModelFacts(model: ModelData): ModelFacts
```

消费者随之收缩：`MountedModel` 带一个 `facts`（一次算好），`measureModel` 直接 `readModelFacts(built.model).clipOfState(ROAR_STATE)`，引擎用它填 `LoadedModelInfo`，UI 不再需要理解 `steps` 的来历（`ExpressionChannelInfo` 里补一句"steps 是秒"即可）。

---

### R7 · `BuiltModel` 是一个不肯定的产物（"这个模型的着色器"其实是进程级缓存）

**证据**

- `builder/modelBuilder.ts:749` `return { model, bin: bb.build(), textures, shaders: lib.files }` —— `shaders` 直接是共享 `ShaderLib` 的文件表（`builder/shaderLib.ts:200`），而 `types.ts:287` 把它描述成模型自己的字段。
- worker 因此**每次回复都把整个库当前累积的内容 + `vs`/`fs` 源码字符串克隆回主线程**（`lineup/buildWorker.ts:32` `postMessage(..., { transfer })` 只转移 bin 与贴图，`shaders` 是结构化克隆）。
- `MaterialPassData.shader` 是缓存文件名 `${s.name}_${blobIndex}.json`（`shaderLib.ts:263`），渲染器拿它当 key（`modelRuntime.ts:286` `env.shader(built, p.shader)`）；找不到变体时静默丢 pass（`modelBuilder.ts:350-353` 两个 `continue`、`modelRuntime.ts:287` `if (!sh) return`）。
- `modelBuilder` 的 750 行是一个函数，内含骨架/贴图/材质/网格/蒙皮/游戏脚本/动画七段；材质编译（`:312-410` 的 `exportMat`）是捕获了 6 个外层变量的闭包，无法单测。
- 错误政策就地决定且没有回报通道：纹理解码失败 `console.warn` 后置 null（`:302-304`）、clip 失败 warn+continue（`:683-686`）、MonoBehaviour 失败静默 continue（`:598-603`），但"没有 mesh"直接 throw（`:584`）。

**为什么这是关系问题**：`BuiltModel` 的数据契约（"这个模型解码后的全部东西"）与实现（"指向全局缓存的一个别名"）不一致，于是缓存策略一改两头崩；而"部分成功"无法表达，消费者只能从 console 里捡信息。

**目标形状**

```ts
export type ShaderVariantKey = string & { readonly __brand: 'ShaderVariantKey' }

export interface BuiltModel {
  model: ModelData
  bin: ArrayBuffer
  textures: Map<string, DecodedTextureBuffer>
  /** 只含本模型的 pass 用到的变体，key 带品牌类型 */
  shaders: Map<ShaderVariantKey, ShaderVariantData>
  /** 可恢复的解码问题：贴图、clip、MonoBehaviour、找不到的 shader */
  problems: BuildProblem[]
}
```

配套：`buildModel` 拆成"输入 → 若干提取器"（`readSkeleton` / `readMeshes` / `readMaterials` / `readRig` / `readAnimations`），依赖用参数表达而不是闭包捕获；`ModelData` 里的游戏脚本字段收进 `gameRig` 子对象（见 R10 的类型分层），让 `measureModel` 这种只关心几何的消费者不必携带它。

---

### R8 · 帧级数据与低频状态挤在同一条 API 上，失败没有通道（UI 侧已经出问题）

**证据**

- `PokemonModelViewer.vue` 里 **16 个 ref 是引擎状态的镜像**（`:313-324` 的 `selectedClip/playing/speed/autoRotate/showGrid/showSkeleton/lightCoef/followCamera`、`:359-363` 的四个增强强度、`:377 currentView`、`:507 scaleMode`、`:311 exprValues`），配 **20 余处命令式推送**（`:395,402,405,406,408,520,521,541,580,582,590,597` 等）。同一份状态要在三个时机重放：挂载（`:545-570` 的 options）、加载完成（`:402-408`）、用户交互（`:421-472`）。漏一处就是静默不一致。
- 引擎 26 个公开方法里视图层用掉 18 个，其中 `setLooping`（`modelViewerEngine.ts:611`）**没有任何调用者**（`grep` 全仓只有定义），而模板却渲染了 `a.loop` 标记（`PokemonModelViewer.vue:254`）——一个"能力有、入口没有"的空洞。`setBackgroundColor`（`:649`）同样无人调用，背景色在 4 处硬编码 `#192338`（`PokemonModelViewer.vue:551,618`、`TextureInspector.vue:152,385`）。
- **加载竞态（真 bug）**：`loadCurrentModel` 每次都 `loading.value = true`（`:390`），而被新加载取代的那一次在 token 检查处返回 null（`:396`），随后它的 `finally` 仍然执行 `loading = false`（`:412-414`）——此时第二次还在下载，遮罩和 spinner 提前消失。
- **失败无出口（真 bug）**：组件只 emit `update:shiny` / `loaded`（`:299-303`），没有 error 事件；`DevModel.vue:249` 置 `texturesPending = true`，只有 `onLoaded` 复位（`:264`）。模型加载失败时 dev 页**永远显示"加载中..."**（`DevModel.vue:116`）。`ViewerEngineOptions.onError`（`types.ts:346`）从未被传入。
- 引擎内也没有"启动失败"与"模型加载失败"的区分，`reload()`（`:417-419`）在引擎构造失败时永远无效。

**为什么这是关系问题**：引擎对外是一条**命令流 + 返回值**，而 UI 需要的是一个**可观察的状态机**。两边各自维护一半真相，靠开发者记忆同步。这不是"UI 写得啰嗦"，是接口形状与使用方式不匹配。

**目标形状**（增量，不推倒现有 API）

```ts
export interface ViewerSettings {
  playing: boolean
  speed: number
  clipIndex: number          // -1 = 绑定姿势（取代 UI 里的魔法值）
  looping: boolean
  autoRotate: boolean
  showGrid: boolean
  showSkeleton: boolean
  scaleMode: ModelScaleMode
  visibilityGroup: number
  lighting: Partial<LightingSettings>
  enhanced: EnhancedRenderSettings
}

export interface ViewerState extends ViewerSettings {
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  /** 引擎每帧自己维护，取代 UI 的 markCurrentView */
  viewKey: ModelViewKey | null
  model: LoadedModelInfo | null
}

class ModelViewerEngine {
  /** 唯一写入路径；逐项判等、幂等 */
  apply(patch: DeepPartial<ViewerSettings>): void
  getState(): ViewerState
  onStateChange(fn: (state: ViewerState) => void): () => void
  /** 高频数据保持"拉"而不是"推"：每帧 60 次的不该进快照 */
  getClipTime(): ClipTime | null
  /** 取代 UI 里的 three 投影数学（ModelViewGizmo.vue:70-105） */
  axesInView(): { key: ModelViewPreset; x: number; y: number; depth: number }[]
}
```

既有的 `setPlaying` 等方法保留为 `apply({ playing })` 的薄包装，因此迁移可以逐项做。
**注意**：`ModelViewGizmo` / `ModelProgressBar` 现在直接吃引擎实例当 prop（`ModelViewGizmo.vue:83-87`、`ModelProgressBar.vue:39-41`）并且 import three（`ModelViewGizmo.vue:65`）——引入上面两个纯数据方法后，它们的 prop 可以变成纯数据，`three` 从 UI 依赖图里退出去，投影数学也能进单测。

---

### R9 · 扩展契约过窄：只有一个 `beforeFrame`，生命周期无主

**证据**

- `ViewerExtension` 只有 `beforeFrame(frame)`（`types.ts:371-373`）。
- 于是 `EnhancedRender` 需要的东西全靠猜：
  - **模型集合变化**：`lineup/lineupScene.ts:66,230,340-343` 用 `holder.children.length !== holdCount` 触发 `enhance.remount()`——数量不变但换了模型时不会重建（例如队列里相邻两只同名模型释放+挂载）；
  - **根节点语义**：`ViewerFrameContext.root` 定义为"当前模型的根节点"（`types.ts:357`），队伍页只能塞进一个 `holder` 组并把"整条队伍的包围盒"（`:356-365`）伪装成 `bounds`；
  - **地面**：引擎传网格位置（`modelViewerEngine.ts:685`），队伍页传"镜头下方的假地面"（`lineupScene.ts:352`），同一个字段两种含义。
- **生命周期无主**：引擎 `dispose()`（`:715-735`）不释放扩展；`EnhancedRender` 由 UI 建、UI 配、UI 释放，顺序写错只表现成"没效果"（`enhancedRender.ts:371` 首行 `if (this.disposed) return` 把所有错误吞掉）。`LineupScene` 里是第二份同样的四步（`:225-234`、`:287`），而且**用的是默认强度**，不是详情页的本地偏好——同一个"增强渲染"在两个页面强度不同。
- `EnhancedRender` 的 `configure`（`:361-368`）把 4 个强度各 clamp 一次，`DEFAULT_ENHANCED_RENDER_SETTINGS`（`:125-133`）同时被 UI 的偏好解析（`PokemonModelViewer.vue:329-356`）和 lineup 的默认值使用——"默认值"这条知识的存放点是对的，但没有对象保证"配置好的实例"是一个。

**目标形状**

```ts
export interface ViewerExtension {
  beforeFrame(frame: ViewerFrameContext): void
  /** 画面尺寸或像素比变了：渲染目标要跟着重建（现在靠 beforeFrame 里比尺寸偷看） */
  resize?(size: { width: number; height: number; pixelRatio: number }): void
  /** 场上的模型集合换了（增、删、替换）——取代 children.length 启发式 */
  modelsChanged?(models: readonly MountedModel[]): void
  dispose?(): void
}

export interface ViewerEngineOptions {
  /** 引擎负责构造、配置、重建与释放；UI 不再持有扩展实例 */
  enhanced?: Partial<EnhancedRenderSettings>
}

/** 宿主端口：队伍场景用同一个构造入口，但自己决定"谁是模型"和"地面在哪" */
export interface StageView {
  readonly models: readonly MountedModel[]
  /** 本轮阴影/地面阴影用的包围盒（多模型时是并集） */
  bounds(): THREE.Box3
  ground(): THREE.Vector3
}
```

`ViewerFrameContext` 相应改成 `{ surface, stage, camera, lightDir }`：`root` 这种"一个模型"的假设消失，`LineupScene` 不必再手工拼 `beforeFrame({...})`，`EnhancedRender` 也不必再被"每次重新 mount"。

**收益**：两处真 bug（数量启发式、地面语义）在这个契约定下来之后自然消失；增强渲染的强度只有一处来源。
**风险**：中——`EnhancedRender` 的 `mount/build` 要改成按 `models` 增量重建；改完必须并排对比详情页与队伍页的阴影/遮蔽。

---

### R10 · 公共面失控：`types.ts` 三层混装、`index.ts` 全量导出

**证据**

- `types.ts` 三层：①Unity 反序列化 DTO（`:21-56` `UnityBundle/TypeTreeNode/SerializedTypeInfo/UnityPPtr`）②解码产物（`:84-288`，含游戏脚本字段 `layers/shaderDrivers/visDrivers/visibilityGroups/loopLayerIndex/clusters`）③viewer API（`:292-422`，还 `import type * as THREE`）。
- `index.ts:1-15` 再导出 15 个模块，包括 `readBundle`/`AssetEnv`/`SerializedFile`/`CID`/`lz4Decompress`/`decodeASTC`/`ShaderLib`/`buildModel`/`mountModel`/`ModelEnvironment`——而 `web/src` 里的实际消费者只用 `ModelViewerEngine`、`LineupScene`、`EnhancedRender(+Settings)`、`decodeBounds` 和若干类型（`grep` 结果：`PokemonModelViewer.vue:267-277`、`PokemonLineup.vue:16`、`DevSize.vue:116`、`DevModel.vue:128`、`ModelTextureThumb.vue:7`、`ModelViewGizmo.vue:66-67`、`ModelProgressBar.vue:32`、`TextureInspector.vue:51`）。
- 唯一的"内部件"使用者是 Node 脚本，而它因为 barrel 会拉进 three/DOM，只好深路径 import（`scripts/build-model-bounds.ts:13-17`）。
- 反向也漏：`DevSize.vue:117` 从 `model3d/lineup/floorLabel` 取 `FEMALE_FORM`（一个显示用常量）——说明"数据契约"与"渲染内部"没有边界。

**为什么这是关系问题**：公共面是"谁可以依赖我、依赖到什么程度"的合同。现在这份合同等于 `export *`，于是（a）内部形状事实上成了公共 API，（b）解码器无法脱离 three 使用，（c）新增资产类型不知道该放哪，只能继续堆进 750 行的 builder。

**目标形状**

```
model3d/
├─ index.ts            ← 只导出查看器要的：ModelViewerEngine / LineupScene / EnhancedRender(+Settings)
│                        decodeBounds / VIEWER_BACKGROUND / 视图相关类型
├─ decode/index.ts     ← 只导出解码器要的：buildModel / BuiltModel / ModelData / ShaderLib / decodeASTC…
│                        不 import three（给 worker、Node 脚本、测试用）
└─ types/
   ├─ unity.ts         Unity 反序列化 DTO
   ├─ model.ts         解码产物（ModelData 等）+ gameRig 子对象
   └─ viewer.ts        ViewerEngineOptions / LoadedModelInfo / ViewerExtension / LightingSettings
```

`types.ts` 里的 `ShaderPropertyType`（`:184-197`）属于"游戏脚本语义"，应随 `gameRig` 移入 `model.ts` 并与 `renderer/shaderProperty.ts` 的消费者放在一起（现在渲染层反过来 import 它）。

---

## 3. 目标分层（一句话版）

| 层 | 拥有的概念 | 对外唯一入口 | 允许依赖 |
|---|---|---|---|
| L0 资产 | 地址、传输、目录、shader 库、构建缓存 | `ModelLibrary` | 无 three |
| L1 解码 | Unity 容器/TypeTree/ASTC/clip/mesh/shader → `BuiltModel` | `buildModel` | 无 three |
| L2 事实 | 动作表、默认动作、表情通道、地面剪切 | `readModelFacts` | L1 类型 |
| L3 运行时 | 环境、挂载、`DrawPart` 上传协议、动画、透明排序 | `mountInto` / `MountedModel` | three |
| L4 表面 | renderer/循环/resize/环境/透明排序/扩展生命周期 | `RenderSurface` | three |
| L5 场景 | 单模型查看器、队伍场景、镜头、镜头车 | `ModelViewerEngine` / `LineupScene` | L3、L4 |
| L6 效果 | 增强渲染、阴影贴图、地面阴影 | `EnhancedRender`（由 L4 构造与释放） | L3、L4 |

目录是否重排**不是重点**。重点是上表右两列真的成立：一个概念只有一个入口，依赖只向下一层。

---

## 4. 迁移路线（按收益/风险排序，可分四次提交）

| 阶段 | 内容 | 涉及文件 | 风险 | 验证 |
|---|---|---|---|---|
| **A. 收口（不改行为）** | ①抽 `ModelLibrary`（含 transport 注入），三个调用点各缩成一行；②抽 `readModelFacts`，`measureModel` 不再造 pose rig；③抽 `RenderSurface`，两个宿主共用；④`index.ts` 收窄 + `decode/index.ts` 分离 | `catalog/config/modelBuilder`、`modelRuntime`、`modelViewerEngine`、`lineupScene`、`measureModel`、脚本 | 低 | `pnpm typecheck`；`pnpm test`；手测详情页/队伍页全部交互；跑 `pnpm bounds` 对比 `data/modelBounds.json` 无 diff |
| **B. 协议化** | ①`DrawPart` 上传协议，增强替身改调用它；②`mountInto` 统一三处挂载（顺带补上引擎的 `preload`）；③`BuiltModel.problems`，删 3 处 `console.warn`；④`ShaderVariantKey` + 只带本模型变体 | `modelRuntime`、`enhancedRender`、`row`、`balls`、`modelBuilder`、`shaderLib` | 中 | 长按拖动 + 半透明特效（火焰/烟雾/糖饰）；worker 消息体积对比；`/dev/model` 换模型不卡 |
| **C. 契约外露** | ①`ViewerExtension` 生命周期 + `StageView`，`LineupScene` 改用统一入口；②`ViewerSettings/State/apply/getState/onStateChange`；③增强渲染归引擎持有（`options.enhanced`） | `enhancedRender`、`lineupScene`、`modelViewerEngine`、`PokemonModelViewer.vue`、`PokemonLineup.vue` | 中高 | 两条路由手测；`WEBGL_lose_context` 计数确认无泄漏；DevSize 导出视频逐帧对比 |
| **D. 可选（先量化再决定）** | ①坐标镜像收归解码出口（`shaderProperty.ts:29-31` 的反解随之删掉）；②顶点属性名进契约；③`ModelViewerEngine` 里的取景/视角过渡（`placeView/advanceGlide/framing`，约 250 行）抽成 `viewerFraming`；④动画控制器拆成 `clipImport`（`buildThreeClip` + 模块级 `clipMetaMap`）/`poseDriver`/`presenter`/`boundsProbe` | 多处 | 高 | 每个通道单独并排截图对比；单测覆盖取景数学 |

**为什么 A 必须排第一**：A 阶段全是"把已有的知识搬到它有主人的位置"，行为零变化，但它是 B/C 的前提——`ModelLibrary` 不先有，`BuildProblem` 无处上报；`RenderSurface` 不先有，扩展生命周期没有宿主可以挂。

**顺带该补的测试**（现在只有 `lineup/__tests__` 有测试，`web/package.json:14`）：
`readModelFacts`（状态名→clip）、`homeViewerFraming`、`fitDistance`、`groundFactor`、`shadeRatioOf`、`slotUvTransform`、`RenderPriority`、`parseQueueTag`、`pickShaderVariant`——这些现在都是纯函数或可纯化的函数，是被注释里的实测数字保护着、却没有被测试保护的规则。

---

## 5. 每一层的具体改动清单（便于拆任务）

**L0/L1**
- `catalog.ts` 三处 `catch → 置空 promise` 合并为一次重试策略；`res.json() as Promise<ModelCatalog>` 改为校验。
- `buildModel` 接 `{ bundles, shaders, signal }`；signal 在解码循环里至少逐段检查（让"取消"不再是谎话）。
- `modelBuilder` 拆成 `readSkeleton/readMeshes/readMaterials/readRig/readAnimations`，`exportMat` 提成可单测的 `readMaterialPasses(material, shaderRecord, keywords)`。
- `shaderLib` 里 `SKIP_PASSES` / `pickShaderVariant` / `parseQueueTag` 移到 `builder/materialRules.ts`（名字与职责一致）。

**L2**
- 新增 `modelFacts.ts`；`MountedModel.facts` 一次算好；`measureModel`、引擎、UI 都改读它。

**L3**
- `modelRuntime.ts` 目前 712 行、四件事（环境 / 挂载 / 每绘制上传 / UV 布局查询）。按 R3 切出 `drawPart.ts` 与 `meshUvQuery.ts`（`slotUvTransform`+`readMeshUvEdges`+`createMeshUvEdgesReader` 共约 200 行），`modelRuntime` 只留"环境 + 挂载 + 释放"。
- `animationController.ts` 815 行、八件事，其中三件是纯数据（CLIP 元数据、动作表、表情通道，见 R6）；`clipMetaMap` 这个模块级 WeakMap（`:89`）改为 `ClipSet` 对象持有（`clips + meta`），控制器构造函数收 `ClipSet` 而不是裸 `clips`。这一步不动 mixer 绕行逻辑——那部分是刻意的、有注释证明的。
- `bounds` 测量（`measureBounds`/`sampleClipBounds`）从控制器移到 `boundsProbe.ts`，因为它的消费者是"取景、队伍排位、构建脚本"，不是动画。

**L4**
- `renderSurface.ts`（R2）。`ModelEnvironment` 归它持有，`light.time` 的推进、`frameListeners`、透明排序、`preserveDrawingBuffer` 的截图入口一并搬过去。

**L5/L6**
- 引擎保留：控件、取景、视角过渡、模型槽、UI API。`ActiveModelRuntime = { ...model, bounds, cutAtGround, view }`（`:268-273`）这个 spread 拷贝要改成显式包装或让 `MountedModel` 带这些字段——spread 拷贝会把未来加的 getter/方法悄悄丢掉，而且 `this.current === runtime` 的身份判断依赖它是同一个对象（`:295`）。
- `EnhancedRender`：按 R9 的契约重建；`ShadowMap`/`GroundShadow` 已经是干净的（上一轮刚拆），继续保持"只认识渲染器 + 一组投射体 + 一个球"。

**视图层**
- `PokemonModelViewer.vue` 的 16 个镜像 ref 换成 `reactive<ViewerSettings>` + 一个深 watch 推 `engine.apply`；`loadCurrentModel` 的竞态用"最后一次加载的序号"而不是共享 `loading`；加 `error` 事件（或读 `state.status`）。
- 抽 `useModelViewer()` composable 接管"建/配/推/释"，`PokemonLineup.vue` 的 15 个对外符号可以收成 `{ scene, settings, commands }`。
- `modelChoiceOf(pokemon, { shiny, female })` 收掉三份模型名解析（`PokemonDetail.vue:296-330`、`DevModel.vue:139-195`、`DevSize.vue:328-343`），并合并 `PokemonModelView`（`web/src/types.ts:59-67`）与 `ModelViewParams`（`model3d/types.ts:304-313`）这对字段完全相同的双份类型。

---

## 6. 顺手要修的小 bug（与重构无关，但都在本次范围内）

1. `PokemonModelViewer.vue:388-414` 加载竞态：被取代的加载把 `loading` 提前关掉（遮罩闪一下）。
2. `DevModel.vue:249/264` `texturesPending` 在加载失败时永不复位 → dev 页永久"加载中"。
3. `DevSize.vue:356` `document.body.classList.add('export-size')` 无对应 remove，且 `<style>` 非 scoped → 导出模式污染全站，跳页后导航栏仍然隐藏。
4. `PokemonLineup.vue:64` `entries` watcher 带 `&& entries.length` → 传空数组永远不清场。
5. `GROUND_CUT_SHADER`（定义在 `renderer/modelRuntime.ts:39`）被两处各判断一遍：`modelViewerEngine.ts:271` 与 `lineup/measureModel.ts:30`——按 R6 收进 `ModelFacts.cutAtGround`。

---

## 7. 看起来像问题、但不该动的

1. **`renderer/shaderPatcher.ts` 与 `enhance/enhancedShader.ts` 的正则补丁**。它们对着 Unity 编译产物做文本改写，是唯一可行的做法，并且有"31 个变体 / 3129 个模型"的扫描记录。要动的是**契约显式化**（R5 的 `anchors`），不是改成 GLSL 解析器。
2. **手写 ASTC / LZ4 / TypeTree 实现**。正确性绑在 spec 上，只有边界校验值得加（`lz4Decompress` 尺寸不符当前返回 subarray 而不抛，`cstr` 无终点检查）。
3. **`animationController` 里绕开 mixer 的那套逻辑**（loop layer、expression、blend、`switched`、事件重放）。注释已经把三.js 的行为差异写清楚，这是"不得不"，不是设计缺陷。要动的是**文件内概念归属**（R6 / §5），不是算法。
4. **两个宿主的镜头模型**。上一轮刚按 `track/dolly/row` 重构过（见 `.zcode/plans/plan-sess_2764a2e3….md`），行为已被逐项核对；本轮不要为"统一"再动它。
5. **`ModelTextureThumb` 翻转、`TextureInspector` 不翻转**。两处都对（一个是 `putImageData` 的左上原点，一个是画布 y 向上变换）。正确做法是给一个 `textureImage(texture, { flipY })` 的 helper 让两边都不再知道存储序，而不是合并成一版。
6. **每帧把数据写进 reactive**（`ModelViewGizmo.vue:101-116`、`ModelProgressBar.vue:80-98`）。60Hz 数据不进 Vue 快照是对的；值没变时 Vue 的 `Object.is` 会挡住重渲染。要改的只是"输入从引擎实例变纯数据"。
7. **`loadSharedShaderLib` 的模块级按 baseUrl 分桶缓存**（`catalog.ts:11-25`）。它不是坏设计，只是"端点 + 缓存"这个对象被拆成了函数 + 模块变量；R1 的 `ModelLibrary` 只是给它一个名字。
8. **`PokemonLineup.vue` 作为薄转发器**。它的问题不是"太薄"，而是"既要转发又要当状态泵又吞失败"；契约确定后它自然变薄。

---

## 8. 证据索引（按文件）

| 位置 | 内容 |
|---|---|
| `model3d/index.ts:1-15` | 公共面 = `export * from './types'` + 14 个内部件 |
| `model3d/types.ts:21-56 / 84-288 / 292-422` | 三层混装；`:330-349` 选项；`:352-373` frame/extension；`:389-407` LoadedModelInfo |
| `model3d/catalog.ts:11-86` | baseUrl 分桶缓存；三处相同的"失败置空" |
| `model3d/config.ts:17-23` | `fetchBinary` 直接吃全局 fetch |
| `builder/modelBuilder.ts:180-185` | `buildModel` 四参数；`:188` 自己 fetch；`:302-304/683-686/598-603` 三处 warn；`:749` `shaders: lib.files` |
| `builder/shaderLib.ts:29-38/48-57/159-194` | 材质策略住在着色器库；`:263` 缓存文件名即 key |
| `renderer/modelRuntime.ts:45-64` | `ModelEnvironment`；`:111-166` 上传；`:240-394` 挂载；`:353-355` 闭包；`:441-477` pose rig + 两处 `as unknown as`；`:488-712` UV 查询 |
| `renderer/modelViewerEngine.ts:135-198` | 八条不变量；`:216-297` 加载与挂载；`:268-273` spread；`:474-523` 取景；`:603-674` 26 个公开方法 |
| `renderer/animationController.ts:89` | 模块级 `clipMetaMap`；`:102-164` clip 导入；`:253-314` 纯数据查询；`:683-726` 派生状态；`:732-814` 包围盒 |
| `enhance/enhancedRender.ts:23-31` | 变体扫描结论（注释即 spec）；`:188` 实现；`:357-411` 生命周期；`:454-481` build；`:536-558` 复制闭包；`:588-652` 阴影/AO |
| `enhance/shadowMap.ts:38-152` | 干净的边界（渲染器 + 投射体 + 球） |
| `enhance/groundShadow.ts:46-59` | `groundFactor`（纯函数，可测） |
| `lineup/lineupScene.ts:91-147` | 第二套宿主不变量；`:225-234` 增强渲染无主；`:336-354` 伪造 frame |
| `lineup/row.ts:436-458` | 第二份挂载用例 |
| `lineup/balls.ts:107-112` | 第三份挂载用例 |
| `lineup/buildWorker.ts:27-40` | 第二份加载协议；`:32` 整库回传 |
| `lineup/measureModel.ts:23-30` | 造 pose rig 只为查 clip 名 |
| `scripts/build-model-bounds.ts:13-18/35-39/46/64-71` | 绕 barrel、patch 全局 fetch、第三份协议 |
| `PokemonModelViewer.vue:313-324/359-363/377/507` | 16 个镜像 ref；`:388-414` 竞态；`:545-570/593-600` 扩展四步 |
| `PokemonLineup.vue:47/126` | 不传 options；15 个对外符号 |
| `DevModel.vue:229-237/249/264` | 每 3 帧轮询 + 身份比较；`texturesPending` 卡死 |
| `DevSize.vue:117/356` | 深取 `FEMALE_FORM`；`export-size` 无清理 |
| `TextureInspector.vue:194-223/279-331` | 重实现 GPU wrap；UV 边布局手工解码 |

---

## 9. 落地记录（2026-12-11）

**§2 的十条现在到哪儿了**：R1（加载协议）、R2（渲染表面）、R6（模型事实）→ A 阶段；R3（绘制协议）、R4（挂载用例）、R7（BuiltModel）→ B 阶段；R8（引擎状态）、R9（扩展契约）→ C 阶段；R10 做了"公共面收窄"，`types.ts` 三分还没做；R5（着色器锚点）待 D 阶段。

### 阶段 A：收口（已完成）

| 概念 | 新入口 | 从哪儿接过来 | 调用点收敛 |
|---|---|---|---|
| 资源与构建 | `model3d/assets/library.ts` 的 `ModelLibrary`（`config.ts` 新增 `AssetTransport` + `defaultTransport`） | `catalog.ts`（已删）的三份缓存 + `findCatalogModel`/`loadSharedShaderLib`/`getBundlesBaseUrl` | 引擎、后台线程、`scripts/build-model-bounds.ts` 各一行 `library.load(name)` |
| 解码侧公共面 | `model3d/decode/index.ts`（不 import three） | — | 后台线程与 Node 脚本从这里取；`buildWorker` 的产物确认不含 three（177 KB，无 `WebGLRenderer`） |
| 模型事实 | `model3d/modelFacts.ts` 的 `readModelFacts` | `ModelAnimationController` 的 `getOrderedAnimations` / `getDefaultClipIndex` / `getExpressionChannels`（已删，`clipMetaMap` 收窄成 `clipSource`） | `MountedModel.facts`、`PoseRig.facts`；`measureModel`、`row.ts`、`roarClock.ts`、引擎都改问它；`GROUND_CUT_SHADER`/`ROAR_STATE`/`SPECIAL_STATE` 归到这一处 |
| 渲染表面 | `model3d/renderer/renderSurface.ts` 的 `RenderSurface` | 两个宿主构造函数里的 8 条不变量 + Timer/rAF/ResizeObserver/环境生命周期/透明排序接线 | `modelViewerEngine`、`lineupScene` 各只剩自己的镜头与编排；透明排序改由 surface 问"场上是谁"（`trackModels`） |
| 公共面 | `model3d/index.ts` 只导出查看器要的东西 | 原先的 `export *`（15 个模块） | 页面侧 5 个值与一小组类型；解码内部件走 `model3d/decode` |

顺带：`package.json` 的 `test` 改成 `src/**/__tests__/*.test.ts`，新增 `src/model3d/__tests__/modelFacts.test.ts`（5 组用例）。

**与评审草稿的两处偏差**（有意）：
1. `ModelLibrary.load` 没有做"同名在飞共用一次构建"。构建结果是几十 MB 的二进制 + 解码贴图，缓存策略该由调用方定（`ModelSource` 按名字去重、引擎按加载序号作废），库只负责顺序与缓存目录/着色器库。等 B 阶段引入 `BuildProblem`、worker 与主线程真正共用一条路时再谈。
2. `decode/index.ts` 暂时用 `export type * from '../types'`：类型三分（`unity.ts`/`model.ts`/`viewer.ts`）留到后面再动，先把"解码不拉 three"这条做到。

### 验证

- `pnpm typecheck`（app + node 两个项目）通过；`pnpm exec eslint src/model3d scripts` 无告警。
- `pnpm test`：49 个用例全过（原有 44 + 新增 5）。
- `readModelFacts` 与重构前三个查询的**逐项等价性**：临时脚本把 HEAD 的实现抄下来，对 5000 个随机 `ModelData`（层/状态/权重/缺失 clip/地面剪切随机组合）比对 `clips`/`defaultClip`/`expressions`/`cutAtGround`，全等；脚本已删。
- `ModelLibrary` 的离线集成检查（临时脚本，已删）：注入磁盘传输后，目录只取一次、`entry()` 命中与未命中、着色器库地址 `bundles/ + catalog.shaders`、找不到模型时的错误文案，全部按预期。
- `pnpm exec vite build` 通过；worker 产物不含 three。
- **未做**：联网的页面实测。本机到 `hisuianvaiken.github.io` 超时，模型加载不了，所以详情页/队伍页/`pnpm bounds` 的手测没跑；这三项需要在能联网的机器上补（重点是半透明特效、镜头过渡、增强渲染开关、导出视频）。

### 阶段 B：协议化（已完成）

| 概念 | 新入口 | 从哪儿接过来 | 影响面 |
|---|---|---|---|
| 绘制前的上传协议 | `renderer/drawPart.ts` 的 `DrawPart` / `createDrawPart` / `drawPartOf` | `modelRuntime.ts` 里的 `uploadDraw` + 三块临时矩阵 + `mesh.onBeforeRender` 闭包 | 主通道仍是 `mesh.onBeforeRender`（现在只调 `part.upload`）；增强渲染的替身网格改为**直接调同一个 `part.upload`**，不再复制闭包、不再伪造 scene 参数；`shownIn()` 变成 `part.shown()` |
| 把模型放进场景 | `modelRuntime.ts` 的 `mountInto`（挂父节点 / 可见性 / 部件组 / 默认动作 / 缩放 / 预编译） | 引擎、`row.show`、`balls.mount` 三份各自拼装的顺序 | 引擎这条顺带补上了原来漏掉的 `preload`（首帧不再现场编译）；精灵球显式 `playDefaultClip: false` |
| 部分失败的出口 | `BuiltModel.problems`（`BuildProblem[]`） | `modelBuilder` 里 3 处 `console.warn` + 4 处静默 `continue`（贴图、动作、MonoBehaviour、缺着色器/缺变体） | `LoadedModelInfo.problems` 带给页面，`/dev/model` 显示成一行提示（正常模型为空） |
| 变体身份 | `ShaderVariantKey`（品牌类型）+ `BuiltModel.shaders` 只含本模型用到的变体 | 原来 `shaders: lib.files`（共享库的别名） | 后台线程回传的着色器变体从"整库"降到"这一只用的那几个"；`variant()` 只在造键时断言一次 |

B 阶段新增单测 `src/model3d/__tests__/drawPart.test.ts`（3 组）：蒙皮开关/相机矩阵/光源时钟/画布尺寸的上传、刚性网格用节点世界矩阵且驱动值盖过材质、可见性沿祖先链判断 + 从网格上取回协议。

验证同 A：`pnpm typecheck`、`pnpm test`（52 个，全过）、`eslint`、`prettier`（新文件）、`vite build`（worker 产物 178 KB，仍不含 three）。联网手测同样待补；B 阶段尤其要并排看**增强渲染开/关**（替身网格的上传改走了新协议）与**半透明部件**（火焰、烟雾、糖饰）。

### 阶段 C：契约外露（已完成）

| 概念 | 新入口 | 从哪儿接过来 | 影响面 |
|---|---|---|---|
| 扩展的生命周期 | `ViewerExtension.dispose?`；引擎在 `dispose` 里释放扩展 | 页面自己 `new EnhancedRender()` / `configure` / 两处 `dispose()` | `PokemonModelViewer` 删掉 `enhance` 变量与四步契约；`LineupScene` 仍自己持有（它是场景宿主） |
| 舞台 | `ViewerFrameContext.stageVersion` | `LineupScene` 的"`holder.children.length` 变了就 remount"启发式 | 数量不变但换了某一只也会重收；扩展自己判断，宿主不再手调 `remount()`（方法已删） |
| 设置的写入 | `ViewerSettings` + `engine.apply(patch, { keepOrientation })` | 视图层 16 个镜像 ref + 20 余处命令式调用 | 每个 setter 变成"判等 → 动手 → 通知"，`apply` 幂等，所以页面可以每次变化都整份推 |
| 状态的读出 | `ViewerState` + `getState()` / `onStateChange()` | 组件的 `playing/speed/selectedClip/currentView/loading/loadError/modelInfo/...` | 组件只剩一个 `state`（shallowRef）+ 若干 computed；`viewKey` 由引擎算（自动旋转时为 null，平滑转动中报目的地） |
| 增强设置的类型 | `EnhancedRenderSettings` 挪到 `types.ts`（`enhancedRender` 再导出） | `enhance/enhancedRender.ts` 里的接口定义 | 设置成了公共面的一部分，`ViewerEngineOptions.enhanced` / `ViewerState.enhanced` 都能引用它 |

配套修的 bug（都是评审 §6 里的）：加载竞态（状态归引擎，被取代的那次不再关掉 spinner）、失败无出口（`status`/`error` 进状态 + 组件 `error` 事件；`/dev/model` 不再永久"加载中"）、引擎初始化失败时"重试"按钮隐藏、`PokemonLineup` 传空队伍不清场、`DevSize` 的 `export-size` 离场不摘。

**这一阶段的验证止于类型与构建**：`pnpm typecheck`（含 `vue-tsc` 对全部模板表达式的检查）、`pnpm test`（52）、`eslint`、`vite build` 全过。**没有浏览器实测**（本机断网，模型下不来），所以这一批改动比 A/B 更需要手测：详情页与 `/dev/model` 的设置菜单逐项、双击切换增强渲染、保存截图、视角坐标轴高亮（拖动后清掉、点轴后转过去）、连续快速换模型时 spinner 与错误提示、`/dev/size` 的增强开关与导出视频。

### 视图层收尾：组件不再认识引擎（已完成）

- `ModelViewerEngine.axesInView(): readonly ViewAxis[]` 取代 `modelAxisInView(axis, out)`：引擎把三条轴在相机里的方向算成纯数字（`{ key, x, y, depth }`），每帧填同一批对象不分配。
- `ModelViewGizmo` 的 props 从 `engine` 换成 `axes: readonly ViewAxis[]`：不再 import three，也不再自己算四元数；`ARM` / 透视 / 淡出这些留在组件里（它们本来就是画法，不是数据）。
- `ModelProgressBar` 的 props 从 `engine` 换成 `time` / `duration` / `frames`，并 emit `seek(seconds, hold)`：它成了纯展示组件，不 import 任何 `model3d` 的东西。"按住不放时播放头钉在原地"这条规则上移到页面（`pinnedTime`），因为那是驱动引擎的事。
- `PokemonModelViewer` 里原来的 `engineRef`（只为把引擎下发给两个子组件）随之删掉；一个 `engine.onFrame` 同时喂视角坐标轴与播放头。

至此 UI 里没有一处 import three，也没有一个组件拿到引擎实例（`PokemonModelViewer` 自己除外——它就是那个宿主）。

### E2E 验证（无头 Chrome，2026-12-11）

网络其实是通的（之前 `HEAD` 超时误导了判断），于是用仓库里已有的 Chrome + CDP 那套（`scripts/render-size-video.ts` 的启动参数）跑了真页面：

| 检查 | 结果 |
|---|---|
| 详情页 `/pokemon/DI0001000` → 点"模型" | 模型加载出来，无错误遮罩 |
| 设置菜单 | 打开正常；5 个分段按钮、8 个滑杆；点"增强"+ 推阴影到 0.65 → `localStorage` 写成 `{"enabled":true,"shadowStrength":0.65,...}` |
| 视角坐标轴 | 点侧视角 → 选中环出现（`viewKey` 由引擎算这条通了） |
| 进度条 | 拨到一半 → 读数 `1.02 / 1.40s`（props + `seek` 通） |
| 双击画布 | 增强关掉，偏好同步写回 `enabled:false` |
| `/dev/size` | 房间、地板、模型（超级妙蛙花/小火龙/火恐龙）、名牌、进度都正常，见 `web/out/smoke/3-size.png` |
| `/dev/size?export=1` → 点导航离开 | `export-size` 类先加上、离开后摘掉（修的那条 bug 确认有效） |
| 控制台 | 全程 0 未捕获异常、0 error/warning |

截图留在 `web/out/smoke/`（被 `web/.gitignore` 的 `out` 忽略）：`1-detail.png`、`2-detail-enhanced.png`、`3-size.png`、`4-after-leave.png`。

> 顺带解释一个"看起来坏了"的现象：详情页的四个角控制器在无头截图里是不可见的，因为 CSS 是 `@media (hover: hover)` 下默认 `opacity: 0; visibility: hidden`、鼠标移入才显形 —— 既有设计，不是这次改坏。

### 阶段 D：前两项（已完成）

| 项 | 做法 | 验证 |
|---|---|---|
| **types.ts 三分** | `types/unity.ts`（Unity 反序列化 DTO）、`types/model.ts`（解码产物 + 动作表/表情通道）、`types/viewer.ts`（公共面，只有它 import three）。`types.ts` 已删；23 个文件的 import 按名字自动改写（模型侧从 `../types/model` 取，解码器一条不碰 viewer）。代价为零：全是类型搬运 | `typecheck`（三文件互不越界）、58 单测、eslint、`vite build`；`decode/index.ts` 现在只 `export type *` unity + model |
| **取景/过渡抽出** | 新增 `renderer/viewDirector.ts` 的 `ViewDirector`：框架计算（三种缩放模式）、预置视角、俯仰限制、平滑过渡状态机、`viewKeyOf`。引擎从 665 行降到 581 行，只留"算框架 → 摆相机 → 设 near/far 与网格线 → 通知状态"这层接线 | 新增 `__tests__/viewDirector.test.ts` 6 组（原始模式的固定机位与注视点、自动模式按包围盒、摆位后报告得出预置视角、过渡先报目的地且路上相机在动、抓住相机就地结束、没有模型时不动）→ 58 个用例全过；无头 Chrome 复跑 `/dev/model`：三种缩放各截一张（`web/out/smoke/d1-d4`）、点轴转到侧视角有选中环（`d5`）、回默认视角（`d6`），0 未捕获异常 |

### 阶段 D：② 属性名契约 + ① 坐标镜像（已完成）

| 项 | 做法 | 验证 |
|---|---|---|
| **② 顶点属性名进契约** | 新增 `model3d/vertexAttributes.ts`：`ATTRIBUTE`（几何体上挂的名字，也是打过补丁的着色器读的变量）、`UNITY_INPUT`（Unity 着色器声明的 `in_*`）、`attributeNameOf()`。`modelBuilder` 写属性、`modelRuntime.createMeshGeometry` 挂属性与补默认通道、`animationController.measureBounds` 取位置/蒙皮、`shaderPatcher` 的注入正则与生成的 GLSL 全部改用它 | 新增 `__tests__/vertexAttributes.test.ts`：断言"Unity 输入名 + `a_` = 几何体属性名"，并真的用一段 Unity 风格的顶点着色器跑 `prepareShader`，检查注入后声明了 `a_POSITION0`/`a_skinIndex` 且把蒙皮结果写回 `in_POSITION0` → 64 个用例全过 |
| **① 坐标镜像收归一处** | 新增 `builder/space.ts` 独占手性规则：`mirrorPoint` / `mirrorQuat` / `mirrorMatrix`（S·M·S）/ `mirrorPositions` / `mirrorTangents`（含 w）/ `toUnityX`。解码器里原来四处手写取负（位置、法线、切线、sortCenter）与 `convPos`/`convQuat`/`mirrorMat` 全部收进来，`math.ts` 只剩"读 Unity 数据"的工具；`shaderProperty.ts` 的反解改成 `toUnityX` 并指向 space.ts；`types/model.ts` 头部写明"这里的数据已经是 three 空间" | 见下：基准快照逐项比对 |

**基准快照怎么做的**：`scripts/snapshot-model.ts`（`pnpm snapshot`）用 9 只真实模型（普通 / 超级进化 / 超级巨化 / 多部件 / 超梦），把"解码 + `mountModel` 之后"的可测量抓成 JSON：整份 bin 的 sha1、节点 TRS、**每条几何属性（位置/法线/切线/UV/顶点色/蒙皮索引与权重/索引）的内容哈希**、蒙皮逆矩阵、动作关键帧的 times/values 哈希、排序中心、透明簇、包围盒。改动前后各跑一次逐项比对：

- 9 只模型**全部相同**；唯一的差异是动作轨道名里 three 每次构造都会换的 `Object3D.uuid`（换成占位符后完全一致）
- 覆盖到 4 个透明簇、35 个蒙皮网格（`pm0012_81_00`）与 2 个表情层的模型
- 已知缺口：这 9 只都没有用 `MT/GroundEffect1st`（地面剪切只影响取景与量包围盒，那条规则已由 `readModelFacts` 的单测扣住）

另外用无头 Chrome 复跑 `/dev/model`：着色器注入改成按契约拼之后模型照常编译渲染（`web/out/smoke/e2e-attributes.png`），0 未捕获异常、0 控制台错误。

### 还剩的收尾

- 无头 Chrome 的冒烟脚本目前仍是一次性的（每轮写完就删）。要长期当回归手段的话，可以照 `scripts/snapshot-model.ts` 的样子整理成 `scripts/smoke-e2e.ts`：起 dev server → CDP 打开三个页面 → 点一遍 → 断言控制台无异常 + 存截图。

## 10. 对着原游戏挖出来的问题（2026-12-11）

### 先看 `unpack/` 里到底有什么能当证据

| 位置 | 内容 | 能证明什么 |
|---|---|---|
| `unpack/cs/Assembly-CSharp/**` | 2930 个 `.cs`，**Il2CppDumper 出来的签名桩**（方法体是空的，只有 `Address(RVA=...)`） | 只能读结构：类、字段、方法名、枚举。行为要靠 `libil2cpp.so` 反汇编 |
| `unpack/apk/assets/bin/Data/**` | Unity 6000.0.71f1 的玩家数据（`sharedassets0.assets` 58MB 等），**TypeTree 被剥掉了（0/88）**，我们自己的解码器读不了；`sharedassets0` 里只有 5 个 Shader，**没有模型着色器**（`GroundEffect1st` 这个名字在整个 Data 目录里搜不到） | 模型与着色器是**运行时下载**的，APK 里没有 |
| `unpack/apk/assets/bin/Data/Managed/Metadata/global-metadata.dat` | 12.4MB 的托管字符串/元数据 | 字符串级证据：托管代码里到底出现过哪些属性名 |
| `libil2cpp.so`（75MB） | 无任何明文（字符串都在 metadata 里） | 不 grep 字符串 |

于是"地面以下"这件事的证据链是：**metadata 里的字符串 + 模型 bundle 的材质数据 + 着色器源码**，加一份复现。

### 证据一：`MT/GroundEffect1st` 到底怎么切

从线上着色器库拉出来（脚本已删，源码留在 `web/out/shader/`）：

```glsl
// 顶点：把世界坐标换到"原点空间"
u_xlat1.xyz = u_xlat0.yyy * hlslcc_mtx4x4_worldToOrigin[1].xyz;   // 84-88 行
vs_TEXCOORD5.xyz = u_xlat0.xyz;

// 片元：原点空间 y < 0 直接 discard
u_xlatb0.x = vs_TEXCOORD5.y < 0.0;
if (u_xlatb0.x) { discard; }                                       // 93-94 行
```

- 它**不是**"把原点以下切掉"的通用规则，而是**一个地面效果体的着色器**：除了 discarding，它还采样 `_GourndEffectMaskTex`（滚动遮罩，`_GroundEffectMaskTex_ST` + `GroundEffectMaskUV` 驱动）、乘 `_GroundEffectCol` 和 `_MaskAddValue`。
- **`_worldToOrigin` 是这套 shader 的矩阵 uniform，不是三个 Unity 内建矩阵之一。**

### 证据二：原游戏从来没喂过这个矩阵

- `global-metadata.dat`（全部托管字符串）里：有 `_GourndEffectMaskTex`、`_orginTransform`、`MitakePrefabEntity`、`AK_PartsSkel01`，**没有 `_worldToOrigin`**（大小写都试过）。
- 模型 bundle 里 Gengar 那 6 个材质只存了 `m_TexEnvs / m_Ints / m_Floats / m_Colors`，**没有 `m_Matrices`**；着色器的属性表里也没有 `_worldToOrigin`（它只是编译进 GLSL 的运行时 uniform）。
- 结论：**Unity 里这个 uniform 会停在 0 矩阵** ⇒ `vs_TEXCOORD5 = 0` ⇒ `0 < 0` 为假 ⇒ **原游戏里这句 discard 实际不生效**。

这是本项目的一处"善意加戏"：`renderer/drawPart.ts` 每帧把 `inverse(originNode.matrixWorld)` 喂给 `_worldToOrigin`，于是**我们切了原游戏不切的东西**。代码里那句注释"The only shader that discards everything below the model's origin"是读着色器得出的推断，而不是对着游戏验证过的行为。

### 证据三：那段被切掉的几何是真的存在，而且和待机动作有关

`pm0094_51_00`（超级耿鬼）：1 个网格 / 6 个材质**全部**是 `MT/GroundEffect1st`；`originNode=14 (Origin)`（根的直系子节点）。

| 量 | 值 |
|---|---|
| 静止姿势几何 | y ∈ [-0.013, 2.626]（底面基本就在原点平面上） |
| 待机全程包围盒 | y ∈ [-0.583, 2.208] |
| 待机时 Origin 节点的运动 | 位置恒 0、朝向恒 +Y（有轨道但都是常值） |

也就是说：**模型静止时底面是平的，待机动画里身体会沉到原点以下 0.58 米**。所以这句 discard 的原始用途是"让下沉的身体在地面处消失"；我们的绑定让这个意图生效，但也正是它产生了硬边。

### 证据四：锯齿从哪来

- `discard` 是**片元级**剔除：被丢弃的片元不参与覆盖率计算，**MSAA 救不了它**。而模型自身的轮廓有 MSAA 抗锯齿 → 于是**同一张图里轮廓平滑、切口锯齿**，这就是肉眼最容易注意到的"不一致"。
- 我们现在的分辨率是 `min(devicePixelRatio, 2)`：在 1× 屏上等于没超采样，切口按 CSS 像素锯齿；手机上 DPR 2–3，同样的 shader 看起来就细得多。
- 现场复现（详情页 473×473 画布，NearestNeighbor 放大 2 倍）：`web/out/smoke/gengar-crop.png`。切口在两只手和身体的底部，是一条**直的硬边**。

### 顺带挖出来的其它问题（都对着证据）

1. **`cutAtGround` 放错了层**：这是**材质/pass 级**的事实（某个材质的某个 pass 会不会切），我们在 `modelFacts` 里把"任意材质用了这个 shader"折成**模型级布尔**，再拿它去裁包围盒（`framing`、`measureModel`）。地面效果体（只有一块地面贴花用了这个 shader）会被错误地裁掉整个模型的包围盒。
2. **切平面绑定的是会被动画驱动的节点**。Gengar 的 `Origin` 在待机里是常值所以没事，但轨道是存在的（6 个动作里 3 个有 pos/rot/scl）；只要某只模型的原点节点被动画带着走，切平面就会跟着扫。
3. **材质矩阵属性没进数据契约**：`exportMat` 只读 `m_TexEnvs/m_Ints/m_Floats/m_Colors`，`m_Matrices` 直接丢弃（Gengar 没有，但别的包可能有），将来一旦出现就会静默失效。
4. **`problems` 通道的一处误报（本次已修）**：`MT/GroundEffect1st` 的第二个 pass 在数据里**没有子程序**（编辑器里留下的空 pass），旧代码把它当"找不到匹配的变体"报了 6 条。现在：没有子程序 → 静默跳过；有子程序但抽不出源码 → 报"抽不出着色器源码"；整个材质一个 pass 都没成 → 报"模型会缺部件"。Gengar 页面的问题列表已清空（`gengar-cut4.png` 对应的一次检查 `problems: []`）。

### 建议（按"要不要现在做"排序）

| 做什么 | 为什么 | 代价 |
|---|---|---|
| **A. 把地面切从"模型级布尔"改成"材质/pass 级规则"** | 现在这条规则同时管着取景与量包围盒，把地面贴花的存在误当成"整只模型都被切" | 小：`ModelFacts.cutAtGround` 换成 `readModelFacts` 给出的"哪些 submesh 会被切"，`framing` 只裁这些 submesh 的范围 |
| **B. 切口的抗锯齿**，三选一：①画布超采样（像素比 2–3，最省事、所有硬边一起受益）；②把 discard 换成"覆盖率渐变"并开 `SAMPLE_ALPHA_TO_COVERAGE`（只动这些材质，效果最好）；③`gl_ClipDistance` 几何裁剪（最正确，但要 `WEBGL_clip_cull_distance` 扩展，WebGL2 支持面还不稳） | 硬边是 `discard` 的固有属性，MSAA 无法介入 | ①小；②中（`shaderPatcher` 里加一条补丁 + 每次绘制开关 GL 状态）；③大且依赖浏览器 |
| **C. 把"喂不喂 `_worldToOrigin`"变成显式策略**：`options.groundCut: 'auto' \| 'off' \| 'origin'`，默认 `auto`＝只在材质确实带 `_worldToOrigin` 的 pass 上喂；并在注释里写清"原游戏不喂"的证据 | 现在是隐式行为，谁也不知道自己和游戏差在哪；显式之后可以用一张游戏截图直接对 | 小 |
| **D. 补 `m_Matrices` 解码**（材质矩阵属性进 `MaterialData`） | 数据契约补全，避免将来静默丢失 | 小 |
| **E. 要真把游戏行为钉死**：用 `unpack/_tools` 里的 Il2CppDumper/ghidra 反汇编 `MitakePrefabEntity.UpdateRenderStates`（0x1ED5B58）与 `ModelController2.Init`（0x1C51678），看它到底把哪些矩阵写进 property block | metadata 只能证明"没有这个字符串"，反汇编才能证明"写了什么" | 中（要起 ghidra，一次几十行伪代码） |

> 进度（2026-12-14）：**A / C / D / E 都已完成**，B 仍未做。E 的结论在下面「2026-12-14：E 反汇编确认」一节。

> 现场结论：**这句 discard 在我们的查看器里是"有效"的（原游戏里是死代码），硬边是 discard 的固有行为**。所以"和原游戏不一致"有两层：一是我们多切了一刀；二是即使要切，也得自己补抗锯齿。切口本身的位置（原点平面）和 Gengar 的建模意图（静止时底面贴地）是吻合的。

### 2026-12-14：A / C / D 已落地（B、E 仍未做）

| 做了什么 | 落在哪 | 结果 |
|---|---|---|
| **A 地面切改到材质/子网格层** | `modelFacts.cutsAtGround` / `ModelFacts.cutMaterials`（逐材质）；`animationController.expandByMesh` 按**子网格自己的索引缓冲**采样，只把会切的子网格钳到 `y ≥ 0` | 取景（`viewDirector`）与 `lineup/measureModel` 里那两处模型级 `min.y = max(min.y, 0)` 一起去掉：量出来的包围盒本身就是"看得见的范围"。只有"既带地面贴花、身体又真的在原点以下"的模型会变；抽查 16 只（含超级耿鬼）只有耿鬼有地面切材质，且 6 个材质全切 → 结果与旧口径一致 |
| **C `_worldToOrigin` 显式策略** | `GroundCutPolicy = 'origin' \| 'off'`，`ViewerEngineOptions.groundCut` → `mountInto` → `drawPart`（喂原点节点的逆 / 喂全 0 矩阵）与量包围盒 | 默认 `origin` 与改动前画面一致（截图核对）；`off` 复刻"原游戏不喂"，顺带看到一个之前没写的耦合：同一个矩阵也是遮罩高度淡出的输入，全 0 时 `_BottomLine`/`_TopLine` 的淡出恒为满值，**整只耿鬼都会变成地面色**（头到脚洋红），不只是去掉切口 |
| **D 材质矩阵属性** | `MaterialData.matrices` + builder 读 `m_SavedProperties.m_Matrices`（9/16 个数，行主序）+ `materialFactory` 按 `mat3`/`mat4` 绑 `Matrix3/4` | 实测这批资源里**没有** `m_Matrices`（Unity 6000 的 `m_SavedProperties` 只有 TexEnvs / Ints / Floats / Colors），所以是补数据契约 + 绑定 + 单测，当前资源不走这条路 |

顺带：`modelBuilder` 把"这个 pass 没有子程序（空 pass，静默跳过）""有程序但找不到匹配变体""有变体但抽不出源码"三种情况分成了三种报告，不再把后两种混成一句。

### 2026-12-14：E 反汇编确认（结论：游戏**不喂**这个矩阵，而且喂不了）

反编译归档在 `unpack/decompiled/`（4653 个类型的原生伪 C + 元数据 + 着色器反射，见那里的 README）。逐层核对：

| 层 | 证据 | 结论 |
|---|---|---|
| 着色器 | `06_shaders/MT_GroundEffect1st/platform18_reflection.txt` 里这个 uniform 的反射名是 **`_worldToOrigin`**，且落在 `VGlobals…`（顶点全局）块里，和 `_ProjectionParams` / `unity_MatrixVP` / `unity_ObjectToWorld` 同一组；`shaderlab.txt` 的 46 个 `Properties` 里没有任何矩阵属性 | 它**不是材质属性**，只能当全局 uniform 由引擎/脚本填；引擎不认识这个名字 |
| 材质数据 | 模型包里 `m_SavedProperties` 只有 `m_TexEnvs / m_Ints / m_Floats / m_Colors`（实扒耿鬼 6 个材质），没有 `m_Matrices` | 材质本身没存过矩阵 |
| 托管字符串 | `05_strings/strings.tsv` 里搜 `worldToOrigin` / `hlslcc` / `ToOrigin` 全部为空；`_orginTransform`（游戏自己的拼写错误）倒是在 | 没人按名字找过它 |
| 引擎 API | `UnityEngine.MaterialPropertyBlock` 在本包里只有 `SetFloat / SetVector / SetTexture / SetVectorArray`，**没有 SetMatrix**；`UnityEngine.Material.SetMatrix` 存在但游戏侧 0 处调用；全局矩阵设置器（`SetGlobalMatrix`）在元数据里**整个不存在**，只有 UI 特效用了 `CommandBuffer.SetGlobalVector` | 原生侧没有任何一条路能写 4×4 |
| 写入方 | 模型材质的每帧写入是 `MitakePrefabEntity.MaterialModifier.Update` → `Renderer.GetPropertyBlock` → `ShaderProperty.Apply(MaterialPropertyBlock)`；全工程 19 处 `SetFloat` + 13 处 `SetVector`，`SetVectorArray / SetColor / SetTexture / SetMatrix` 都是 0；`ShaderProperty.PropertyType` 枚举只有 Float / UV / ColorUV / LayerUV / OverrideScaleColorUV / SeparateColorUV / GroundEffectMaskUV / DisplacementUV / MaskU / NegateFloat / BillboardScale | 数据驱动的属性名也只会落到 `_X` / `_XU` / `_XV` / `_X_ST` 这类 float / vec4 槽上 |

结论：**原游戏里 `_worldToOrigin` 恒为全 0 矩阵**，于是原点空间高度恒 0：`if (vs_TEXCOORD5.y < 0) discard;` 永远不成立（死代码），遮罩的高度淡出 `((y*100-BottomLine)/(TopLine-BottomLine))` 恒为满值（整只模型都吃 `_GroundEffectCol`）。也就是说 `'origin'` 是我们自己的重建（好看、贴近建模意图），`'off'` 才是游戏实际行为——两者都已可用，默认仍取 `'origin'`，理由和视觉后果写在 `GroundCutPolicy` 的注释里。

还留着：**B 切口抗锯齿**（`discard` 是片元级的，MSAA 不管用；要么抬高像素比，要么把 discard 换成覆盖率渐变）。

### 2026-12-14：地面挡住地面以下的部分（海地鼠的沙堆）

现象：海地鼠（`pm0960_00_00`）在查看器里，底座那块沙堆有一半露在地面以下。查下来：

- 它是**两个网格**：`BodyASkin`（y 0.04..1.20，看得见的上半身）和 `BodyBSkin`（y **-0.173**..0.09，x ±0.30 / z -0.26..0.36 的扁平沙堆）；
- 沙堆的材质是 `MT/Standard1st`，**不是** `MT/GroundEffect1st`，所以游戏里那句 discard 管不到它（四个材质 `cutMaterials` 全 false）；
- 它也不是被可见性分组/驱动藏起来的（`visibilityGroups`、`visDrivers` 都是空），材质不透明、`_ConstantAlpha=1`。

也就是说：**原游戏和上游网页查看器都没有把这块藏起来**（上游 `js/model.js` 里连 `worldToOrigin` 都没喂）。但我们的查看器有明确的"地面"（网格线 + 地面阴影 + 落地点），模型却可以穿到它下面去，看起来就是错的。

修法：引擎在落地点摆一块**不画颜色、只写深度的平面**（`ModelViewerEngine.groundOccluder`，比地面低 1 mm，`renderOrder -2`，在网格线与地面阴影之前画），于是地面以下的部分被挡住：海地鼠的沙堆变成"贴在地上的一摊"，`auto` 模式下落地点本来就是模型最低点，什么都不会被切。超级耿鬼、妙蛙种子等截图核对过，画面与改动前一致。

### 2026-12-14：`modelBounds.json` 按新口径重测（1532 只，全顶点精确）

- 量的代码和后台线程是同一段（`measureModel` → `measureBounds`），所以文件与运行时现在**逐位一致**；重测脚本带磁盘资产缓存，第二轮起 1532 只只要 1 分钟；
- 抽样改成"顶点少的模型全看、顶点多的按 `MEASURE_MAX_SAMPLES` 抽"：顺带把旧文件里由 2000 点抽样带来的误差修掉了（例如无极汰那待机包围盒 0.324..11.638 → **0.316..11.715**，与全顶点精确值一致）；
- 和旧文件比：**345 / 1532** 只不同；其中 **64** 只的待机 `min.y` 变低（旧抽样漏掉了最低的顶点），其余是毫米级的采样差；没有一只模型缺失或多余；
- 抽查 5 只（无极汰那、酋雷姆、喷火龙、超级耿鬼、海地鼠）与"遍历全部顶点"的精确值核对，差 0.000；
- 大小对比页用新数据跑过（55 fps，模型都站在地面上，名字/身高在脚下）。
