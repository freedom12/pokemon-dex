# 3D 渲染模块设计说明

这份文档收纳 `web/src/model3d` 渲染侧的设计说明：为什么这么做、游戏里对应的是什么、数值是量出来的还是调出来的。
代码里只留 1–3 行摘要 + 指向本文的链接，免得实现文件被大段背景说明淹掉。解码层（`unity/`、`texture/`、
`builder/`）的说明仍留在代码里——那里的注释是逐字节格式的笔记，和实现贴得更紧。

读的时候记住一条：这里的每一处"和游戏不一样"都是有意为之，理由都写在对应小节里。

---

## 模块分层

- `renderer/`：用游戏原版着色器把 Unity 模型画出来。材质（`materialFactory`）、每个网格每帧的上传协议
  （`drawPart`）、模型层（`modelRuntime`）、透明排序（`renderPriority`）、相机取景（`viewDirector`、
  `homeViewerFraming`）、动作（`animationController`）、渲染表面（`renderSurface`）。
- `enhance/`：在原版渲染之上叠加的东西——自阴影、物理高光、镜面环境反射、环境漫反射、环境光遮蔽、地面阴影。
  它们不改进原版材质对象，只换上一份克隆。
- `types/viewer.ts`：页面与引擎之间传的形状（设置、状态、加载回来的模型信息）。

---

<a id="ground-cut-policy"></a>

## 地面切割策略（`GroundCutPolicy`）

`MT/GroundEffect1st` 会在 `hlslcc_mtx4x4_worldToOrigin` 的原点空间里弃掉模型原点以下的所有片元。这是一个
"地面特效"外壳，本意是藏住沉到地面以下的部分：超级耿鬼的待机动作会扎进地面半米。

**这个矩阵在游戏里从来没被写过，在这个版本里也写不出来**：

- `UnityEngine.MaterialPropertyBlock` 只有 float / vector / texture 三种 setter，没有矩阵的；
- 模型侧的代码（`MitakePrefabEntity.MaterialModifier` → `ShaderProperty.Apply`）只写 `SetFloat` / `SetVector`；
- 反编译出来的全部游戏方法里没有任何一处调用 `Material.SetMatrix` 或任何全局矩阵设置（元数据里就没有）；
- 这个名字不在托管字符串里，不在任何材质里（bundle 里连 `m_Matrices` 都没有），也不在着色器的 `Properties` 里；
  它的反射槽位 `_worldToOrigin` 和顶点全局量放在一起，只有引擎会填，而引擎不认识这个名字。

所以 Pokémon HOME 里这个 uniform 一直是零矩阵：原点空间高度处处为 0，`y < 0` 永不成立，什么都不会被裁掉。
**切割，以及遮罩随高度做的衰减，在游戏里都是死代码。**

查看器的两种策略：

- `origin`（默认）：把原点节点的逆矩阵喂进去，让切割落在模型自己的地面高度上。这是着色器作者的意图，也是
  查看器一直以来的做法——超级耿鬼的待机动作因此有平底。**这是查看器的重建，不是游戏的行为。**
- `off`：把 uniform 留在零，和出货版本一致：不裁任何东西，模型有多少显示多少。

同一个矩阵还带着 `MT/GroundEffect1st` 给屏幕空间地面遮罩做淡出用的原点空间高度（`_BottomLine` /
`_TopLine`，单位是原点以上的厘米）。两件事绑在一起：矩阵为零时高度处处是 0，淡出取满强度，整个身体都会
刷上地面特效的颜色——超级耿鬼会从头顶到脚底变成洋红，而不是只有腰以下。所以 `off` 适合用来和游戏对照，
**不适合单独用来关掉切割**。

---

<a id="render-surface"></a>

## 渲染表面（`renderSurface`）

一个 canvas 上的渲染器、场景、循环，以及它们的不变量。单模型查看器（`modelViewerEngine`）和大小对比的
队伍（`lineup/lineupScene`）都建在它上面。这里放的是"用游戏原版着色器画 Unity 模型"这件事本身要求的、
漏掉不会报错只会让画面悄悄不对的东西：

- three 的色彩管理要关掉、`outputColorSpace` 保持 `LinearSRGBColorSpace`（不做转换）：游戏原版走 Gamma 色彩空间，
  着色器直接输出显示值；增强材质的线性输出版在自己片元末尾编码 sRGB。见下面 `game-color-space`；
- 火焰 / 烟雾的模板通道要 stencil，截图（`preserveDrawingBuffer`）也要用同一个上下文；
- 透明部件按 Unity 的队列 + `RenderPriority` 算出的距离排序（`compareTransparent`），宿主要告诉它场上有谁；
- 模型着色器的时钟（`_Time` 等）由场景推进，暂停时也照走；
- 画布尺寸跟着父元素走，相机宽高比一起更新。

宿主只提供"这一帧要做什么"：`start(onFrame)` 之后每帧拿到 dt。导出视频那种自己按固定步长推的用法，用
`setManual(true)` + `advance(dt, draw)`。

---

<a id="game-color-space"></a>

## 游戏原版的色彩空间（Gamma）——大岩蛇口腔发白的根因

官方 Android 包的 `PlayerSettings` 写着 `m_ActiveColorSpace = 0`（Gamma）。Unity 在 Gamma 色彩空间下：

- 贴图采样不解码 sRGB：颜色贴图里的字节直接当 0–1 的显示值进着色器（`NoColorSpace`）；
- 材质的颜色属性不做 sRGB→linear 转换，原样进 uniform；
- 片元输出不再做 linear→sRGB 编码，写进帧缓冲的就是最终显示值（游戏 GLES3 源码里没有 `_lin2srgb` 那一步）。

查看器以前把整个流水线当成 Linear：颜色贴图按 `SRGBColorSpace` 上传（采样时解码），材质颜色做 sRGB→linear，
`shaderPatcher.encodeSrgbOutput` 在片元末尾补一次 linear→sRGB 编码。对普通表面这只是两种等价表示，但 `MT/Bump`
的**加色顶光**是在非线性输出前直接加到颜色上的，两种表示不再等价：

- 大岩蛇（`pm0095_00_00`）口腔内壁是子网格 4 / 材质 `BodyAVco02`。它的 UV 落在 `BodyA_col` 的纯黑区（存储值
  15/255≈0.059），法线朝上（世界 `N.y≈0.67`），`_GlobalAntiGlare=1`。顶光
  `0.5 · (1 − glare·min(lum,1)) · max(N.y,0) · 漫反射亮度` 这一项线性值约 `0.335`：
  - 线性流水线：黑反照率先被解码成 0.0048，顶光 `0.335` 经 `_lin2srgb` 编成约 157/255，口腔被洗成中灰（实测
    口腔像素 130–158，参考图 64–90）；
  - 游戏 Gamma 流水线：黑反照率保留 0.059，顶光 `0.335` 不编码直接显示为约 86/255，与参考图一致（实测 68–96）；
    身体其他部位没有额外阴影，颜色也与参考图相符（额头约 180，参考 185）。

所以这不是模型、法线、贴图或实时阴影的问题：口腔本来就只有这块黑底向上、被加色顶光抬起来。修复放在原版
渲染路径里（`modelRuntime.mountModel`）：每个 pass 默认只造 Gamma 版本材质（`ModelEnvironment.gammaShader`
不补编码 + `gammaDefaults` + 原始贴图 + 材质颜色原值）。sRGB 解码版的颜色贴图与线性输出版材质**不预建**；
`userData.linearSource` 存的是按需工厂，`EnhancedRender.build()` 第一次真正启用增强时才调用它，建好的材质与
贴图随后进入模型的 `disposables`，从不启用增强的会话不付第二套材质的构建与显存。线性输出版**只给增强渲染克隆**：
增强模式继续用原来的线性流水线、自己的阴影/高光/环境/遮蔽，观感与参数不变；原版不跑增强的任何通道。

---

<a id="part-upload"></a>

## 部件绘制协议（`drawPart`）

Unity 的着色器从材质 uniform 里读相机矩阵、光源、时钟；蒙皮开关、骨骼贴图、材质驱动算出来的值也在那里。
这些都必须在"将要绘制"的那一刻上传，所以"怎么上传"是一条协议，不是某个回调里的私事：

- 主通道：three 在画每个网格前调用 `part.upload`（挂在 `mesh.onBeforeRender` 上）；
- 增强渲染的替身网格（阴影贴图、遮蔽预通道）：直接调同一个 `part.upload`，用那一遍的相机。

协议挂在网格的 `userData.part` 上（`RenderDrawable`），拿到网格的任何人都不必知道它内部怎么算。以前它是
一个裸的 `mesh.onBeforeRender` 闭包，替身网格只能把整个闭包偷走，还要伪造 `scene` / `camera` 参数才能让里面
的代码不炸。

---

<a id="model-runtime"></a>

## 模型层（`modelRuntime`）

解码层交出的是纯数据 `BuiltModel`。这一层把它变成 three 里能画的东西：骨骼、蒙皮贴图、网格、材质、动画
控制器、透明排序用的距离，以及每次绘制前 Unity 内建 uniform 的上传；另外是两件不需要渲染的事——量一个
动作全程的包围盒（给没有渲染器的地方用，如后台线程）、读网格的 UV 布局。

一个场景里所有模型共用一个 `ModelEnvironment`：光源与时钟（`sceneLight` 的 `SceneLight`）、Unity 的内置贴图、
准备好的着色器。单模型查看器和多模型的大小对比都建在这一层上，**模型的画法只有这一份**。

### 默认光照方向（`sceneLight`）

游戏的 `level0` 场景只有一个 Directional Light（白色、强度 1、`m_Intensity=1`，`_WorldSpaceLightPos0` 由它的朝向给出）：
本地四元数 `(x=0.10938167, y=-0.87542611, z=0.40821788, w=0.23456976)`，也就是 Euler `(50°, 30°, 0°)`。
灯光 forward 是 `(-0.3213938, -0.7660444, -0.5566704)`，指向光源的方向（着色器的 `_WorldSpaceLightPos0.xyz`）是
`(0.3213938, 0.7660444, 0.5566704)`。按查看器的约定 `dir = (sin(az)cos(el), sin(el), cos(az)cos(el))` 换算为
**方位角 30°、仰角 50°**；`DEFAULT_LIGHTING` 与 `SceneLight` 的初始方向都用这组值（以前是 35° / 40°，来自上游网页查看器）。

<a id="uv-layout"></a>

### UV 布局（`slotUvTransform` / `readMeshUvEdges`）

一个贴图槽最终按哪套 UV、经过什么变换被采样，是从着色器程序里读出来的，不是从材质里读的。Standard 系的
着色器里所有槽都取颜色图的坐标，`uv[_ColorMapUvIndex] * _Col0Tex_ST + _ColorBaseU/V`；发光贴图也一样，
除非它们自己的开关把 UV 送到 layer 1；尽管材质为每个槽都存了自己的 scale / offset。`_L1Col0Tex` 有自己的一份。
球面环境图不按网格 UV 采样。火焰、烟雾、视差高度图和位移贴图各有自己的 `_ST` 和自己的 UV 集（火焰和烟雾
还会滚动）。pass 的着色器没声明这个槽，就给 null。

`readMeshUvEdges` 返回"材质采样 `file` 这张贴图的每个 submesh"的 UV 边，位置就是着色器采样的位置（经过同一套
变换，不折回 0..1），每条边四个数（两端的 u、v）。几个实现上的约定：一个 submesh 被多个 pass 画时共用一份
geometry，所以每份 geometry 只读一次；两个槽共用同一种布局时只列一次；一条边不管多少三角形共用都只列一次。
没有任何着色器按网格 UV 采这张贴图时（球面环境图）返回 null。

`createMeshUvEdgesReader` 在外面再包一层缓存：材质驱动会逐帧移动 UV 变换，所以只有当 UV 输入真的变了才重读，
调用方轮询得到的数组在没动的时候是同一份（`UV` 窗口靠这个判断要不要重画）。

---

<a id="render-priority"></a>

## 透明排序（`renderPriority`）

对应游戏里的 `SmartPoint.Components.RenderPriorityController`，每个模型一份。

Unity 画透明物体是从远到近，按包围盒中心到透视相机的距离（正交相机按视深度）。要覆盖这个顺序，游戏会移动
每个 cluster renderer 的包围盒中心。`OnPreCull`（libil2cpp.so 0x23E2BAC）每帧做一遍：用选择排序按
`WorldToScreenPoint(node.position).z` 就地排注册列表（远的在前），然后按这个顺序走一遍，给每个启用的
renderer 取 `d = min(d - step, 根骨骼的距离，没有根骨骼时是自己的距离)`，从 `float.MaxValue` 开始，再把中心
放到过那根骨骼、距离为 d 的相机射线上。沿链的距离严格递减，所以 cluster 出来是从远到近，每个 cluster 内的
renderer 按数组顺序；第一个 renderer 保持自己的真实距离，其余透明 renderer 按各自的距离混进去。

查看器从不做剔除，所以"移动中心"在这里等价于"排序距离"。`step` 按相机类型取（透视 0.01 / 正交 0.001）。

---

<a id="framing"></a>

## 取景与视角

### 游戏查看器的取景（`homeViewerFraming`）

Pokémon HOME 的模型查看器**从不测量模型**，只有主数据说了算：

- `PokemonSetController.InitModelForUI`（libil2cpp.so 0x1C5AA98）按 `scale1 * GetScaleFix(View)` =
  `scale1/100 * scaleView/100` 缩放模型，放到 `positionOffset`；
- `ModelController2.Init`（0x1C51678）把模型高度设为 0（pm0094_51_00 超级耿鬼是 `(1 - scale) / 2`），
  瞄准它上方 `viewCenterYFix/100` 处，把相机放在正前方 4.5 个单位；
- 视野在瞄准点上下各一个模型单位（缩放上下限就是正交尺寸），所以宝可梦在屏幕上是它的真实大小：烟雾之类的
  宽大或高耸的附件既不能把它推远也不能把它缩小。

查看器让模型保持自己的尺度，所以这里所有的量都先除以模型缩放。

### 相机的取景与过渡（`viewDirector`）

宿主的用法：挂上模型时 `setModel()` 然后 `frameModel()`（或 `frameKeepingOrientation()`）；页面要某个预置
视角时 `viewFrom(preset, true)`；每帧 `advance(dt)` 推进过渡；用户抓住相机时 `stop()`（过渡就地结束）。

每次取景都会通过 `onFraming()` 报到宿主，宿主的网格线与地面阴影**只能在那一处**跟着摆：取景会改模型根的
高度（原游戏把超级耿鬼抬离地面），漏掉任何一条重新取景的路径（换模型 / 换缩放保住角度的那条），地面就会
停在上一只模型的位置上。

---

<a id="shader-property"></a>

## ShaderProperty（`shaderProperty`）

逐帧算一个 `ShaderProperty`，把结果写进 property block，和 `MitakePrefabEntity.ShaderProperty.Apply` 一样。
公式是游戏的，在 Unity 空间里算：`p` 是 `textureTransform.localPosition`，`s` 是 `uvScale`，`o` 是
`overrideTextureTransform.localPosition`。节点位置存的是 three 空间（解码时镜像过，见 `builder/space.ts`），
所以进来时先转回 Unity 空间——这是唯一需要反解空间的地方。

---

<a id="animation-controller"></a>

## 动作切换与拖动播放头（`animationController`）

### 带过渡的动作切换（`playClipBlended`）

和 `playClip` 一样在 base 层上播，但会"淡入"：`duration` 秒之内把姿势从切换那一刻 base 层和 loop 层的姿势
混到新动作自己的姿势，这样从任意相位的循环待机切出去都不会跳。数值是量出来的：对有吼叫动作的模型统计，
从中途切到吼叫第一帧，骨骼转角的中位数是 22°、90 分位是 68°。留下的姿势会被冻住；新动作不管的节点淡回
静止姿势。只有姿势是渐变的，渲染器从姿势里读的东西（见 `switched`）立刻换成新动作的值。游戏里状态之间是
靠 animator 的 transition 交叉淡入的，bundle 里的层数据没有这一份，所以时长由调用方给。

### 拖动播放头（`seek`）

把 base 动作的播放头移到 `time` 秒（查看器的进度条）。跳过去的那一段不跑事件：loop 层取"动作自己的事件在
`time` 时留下的状态"——到那一刻为止的最后一个事件决定它的权重，而它的时钟读起来像动作从打开它的那个事件
起一直播了下来，所以拖到某个时间点总是同一副姿势。到 `time` 为止没有这类事件的动作，层保持原样。Unity 在
倒带之后怎么处理事件不得而知（见事件移植的相关说明），这是查看器自己的规则。

---

<a id="enhanced-render"></a>

## 增强渲染总览（`enhance/enhancedRender`）

`ModelViewerEngine` 的渲染扩展（`ViewerExtension`）。引擎每帧在正式绘制之前把 renderer、scene、camera、
模型根节点、默认动作全程的包围盒、落地点和光照方向交给这里；其余都在本模块内完成，原版渲染路径的代码和
运行时状态都不改。

做法：

- 增强材质是原材质的克隆，着色器换成 `enhancedShader` 的补丁输出（`onBeforeCompile`）。切到"增强"只是把
  每个网格的 material 换成克隆，切回就换回原材质；原材质对象、原着色器源码、three 里已有的程序都原样保留。
- 阴影贴图是一张独立的渲染目标：用查看器自己的顶点着色器（蒙皮、顶点位移都与原版一致）把模型画一遍深度，
  画进本模块自己的场景和相机。范围是模型在默认动作全程的包围球（随模型根节点旋转）。它的深度贴图是阴影贴图，
  颜色贴图存同一深度的 8 位副本：软阴影滤波（`passShaders` 的 `SOFT_SHADOW`，模型的受光面和地面共用）读它
  得出遮挡物离被遮的点多远。
- 所有增强材质共用同一批 `uEnh*` uniform 对象，每帧只更新一次；替身网格（投影用的深度、遮蔽用的深度和法线）
  直接复用增强材质的 uniforms，所以查看器每帧的上传（`mesh.onBeforeRender`）同时喂给它们。
- 接地平面是扩展放进引擎 scene 的唯一一个对象：一块乘法混合的平面，放在模型的落地点，只在阴影落到的地方
  压暗背景（着色器见 `passShaders`）。
- 环境光遮蔽：先用主相机把模型再画一遍深度和法线，按地平线算出这一帧的遮蔽，再和之前各帧在同一表面位置上的
  累积结果合起来（静止几帧后没有噪声），最后按画布分辨率滤波，贴图由模型着色器的补丁乘进着色结果。

覆盖范围（2026-12-09 扫描，全目录 3129 个模型共用到 31 个着色器变体）：补丁挂进了全部 23 个带卡通光照的
变体——`MT/Standard1st`、`MT/Standard2nd`、`MT/StandardGen9`、`MT/Displacement`（2 个受光变体）、
`MT/GroundEffect1st`、`MT/Bump`。火焰 / 烟雾遮罩（`MT/Fire*`、`MT/SmokeMask`）和 `MT/Displacement` 的两个
不受光变体没有可挂的光照项，保持原材质，既不接收也不投射。

与游戏的差别（读自着色器包）：游戏里只有 `MT/Standard1st`、`MT/Bump`、`MT/Displacement` 带 ShadowCaster
通道，`MT/StandardGen9`、`MT/Standard2nd`、`MT/GroundEffect1st` 只接收、不投射（也没有 Fallback）。这里所有
不透明的受光材质都投射。游戏的高光保留不变，叠加上去的物理高光是同色的。地面、镜面环境反射、环境漫反射和
遮蔽在游戏的着色器里都没有对应物，都是查看器自己加的。

### 几个调出来的数值

- **材质暗面色占比** `DEFAULT_SHADE_RATIO = 0.63`：材质自己没说时的暗色占亮色的比例（按亮度）。3129 个模型里
  1329 个有同名材质，材质均值的均值中位数是 0.63（2026-12-09 扫描，base 层，线性光）。
- **遮蔽邻域半径** `OCCLUSION_RADIUS = 0.09`：按模型的"围度"（`measureGirth`：各部件包围盒最短两条边的
  几何平均，世界单位）取比例。按模型而不按画面取，近景里才不会被放大；按建模时的模型取，才不会随动作长大；
  按最短两条边而不按对角线取，像大岩蛇这种长条模型才不会按尾巴的宽度被遮挡。0.09 在喷火龙身上约等于身高的
  十分之一：趴到肚子上的手臂，它的阴影能绕手臂约三分之一圈。2026-12-10 的并排对比里 0.07 几乎看不出来、
  0.10 比第一版更宽（用户觉得太宽）。
- **遮蔽的屏幕上限** `OCCLUSION_SCREEN_RADIUS = 0.075`：世界半径在近景里会缩到它，让遮蔽留在部件交接处，
  而不是被搜索到半个屏幕外；默认视角下只有占满高度大半的模型才会碰到它。
- **单帧方向数** `OCCLUSION_SLICES = 3` / `OCCLUSION_FIRST_SLICES = 8`：单帧有噪声，要和前几帧平均；
  模型的第 1 帧、以及关掉遮蔽后重开的那一帧没有可平均的对象，就一次用满所有方向。模型转动时新露出来的部分
  也没有平均：2 个方向时喷火龙有 1% 的像素和真值差 0.06 以上，3 个方向时差 0.04 以上（2026-12-10）。
- **时间平均占比** `OCCLUSION_BLEND = 1 / 12`：60 帧/秒时约四分之一秒收敛。越小越稳、跟得越慢。

---

<a id="enhanced-shader"></a>

## 着色器补丁（`enhance/enhancedShader`）

把查看器准备好的 Unity 着色器源码（`shaderPatcher.prepareShader` 的输出）改写成增强版。原源码不动：增强材质
是原材质的克隆，在 `onBeforeCompile` 里换上这段输出。

注入的名字以 `uEnh` / `vEnh` / `_enh` 开头，避开 HLSLcc 生成的名字（`u_xlat*`、`vs_TEXCOORD*` 等）。

只挂四个结构，每个都是这一类着色器的固定形状（2026-12-09 拿目录里 3129 个模型用到的 31 个变体核对过）：

1. 顶点阶段 `main` 的末尾：这时 `vs_TEXCOORD3` 装着片元阶段用来着色的世界坐标（`MT/Displacement` 是位移后的
   顶点），`in_NORMAL0` 是蒙皮后的法线；
2. 片元阶段的卡通光照：`L = max(1 - coef * (1 - saturate(N.L)), 0)`，Gen9 是 `saturate(1 - coef * N.L)`，
   `MT/Standard2nd` 是纯 `saturate(N.L)`；
3. 片元阶段对发光遮罩的采样；
4. 片元阶段输出前的那次 sRGB 编码（`shaderPatcher.encodeSrgbOutput` 加的那行）——只在线性输出版（增强克隆的
   `linearSource`）里有；游戏原版的 Gamma 材质不编码。

软阴影滤波是 `passShaders` 的 `SOFT_SHADOW`，插在片元阶段 `main` 前面；增强渲染里那些不是"打过补丁的 Unity
阶段"的程序（接模型阴影的地面、环境光遮蔽）也在那个文件里。

### 阴影项（`shadowLines`）

游戏自己着色器里的阴影项：`DIRECTIONAL SHADOWS_SCREEN` 变体把卡通系数乘上
`max((atten - 1) * saturate(N.L) + 1, 0)`，其中 `atten = raw * (1 - _LightShadowData.x) + _LightShadowData.x`。
`MT/Bump` 里的原文是：

```
u_xlat1.x = textureLod(hlslcc_zcmp_ShadowMapTexture, txVec0, 0.0);
u_xlat9 = (-_LightShadowData.x) + 1.0;
u_xlat1.x = u_xlat1.x * u_xlat9 + _LightShadowData.x;
u_xlat16_27 = u_xlat1.x + -1.0;
u_xlat16_4.x = dot(N, L);          // clamp 到 0..1
u_xlat16_27 = u_xlat16_4.x * u_xlat16_27 + 1.0;
... L = u_xlat16_27 * L
```

所以 `uEnhShadowParams.x` 就是 `_LightShadowData.x`：被遮住的点保留多少光。游戏只采样一次（硬阴影）；这里
`raw` 换成受光面和地面共用的软阴影滤波。斜率和像素footprint 要在分支外面算——分支里没有导数定义。

### 物理高光（`SPECULAR_LINES`）

用这一阶段的光算一个 Cook-Torrance 高光，叠在游戏自己的高光之上（游戏那份保持不变）。资产没有粗糙度或金属
贴图，所以粗糙度取"叶瓣和游戏的一样宽"的那个：游戏的高光是 Phong 的 `pow(dot(L, reflect(V, N)), _SpecularPower)`，
等于 Blinn-Phong 指数 `4 * power`（反射把半程角翻倍），Beckmann / GGX 取 `alpha² = 2 / (n + 2)`。强度乘材质的
高光倍率（`uEnhSpecScale`），美术逐材质调的权重因此延续下来。F0 取电介质的 0.04。乘 `3.14159265` 是把光照
放回游戏着色所用的量纲（正对光的白面是 1）。可见性项是 Filament 的 `0.5 / mix(2 NoL NoV, NoL + NoV, roughness)`。

和游戏的高光一样（`_BaseColorAddEnable` 打开时按着色后的底色缩放），它乘的是这一阶段已经着色出来的颜色：**它
提亮材质自己的颜色**。在白面上盖一层白色光泽正是之前模型看起来油腻的原因。

---

<a id="pass-shaders"></a>

## 独立通道着色器（`enhance/passShaders`）

增强渲染里不是"Unity 着色器补丁"的程序（补丁在 `enhancedShader`）：

- `SOFT_SHADOW`：软阴影滤波，模型的受光面（`enhancedShader` 把它注入游戏着色器）和地面共用。阴影近实远虚：
  在被遮的点周围读阴影贴图的深度，得出遮挡物离这点多远，越远滤波越宽（percentage-closer soft shadows）。
  模型每帧只画一遍投影，深度既写进采样用的阴影贴图（比较采样器，读不出数值），也用 8 位写进它的颜色附件。
  半影宽度有下限（`uEnhShadowParams.z` 个画布像素）：遮挡物贴近被遮点时，光源大小给出的半影只是一像素的
  零头，比像素还锐的边只会走样。于是模型的阴影边在任何相机距离下都像地面那样软，近景里还会变宽。
  一次 tap 算作"被遮"的条件是那里有比被遮点离光源更近的遮挡物；比较用的深度取被遮表面在 tap 处的自身
  高度（一阶近似就是它的斜率），所以朝光抬起的表面不会自遮，而更远的地方永远不算——比点更远离光源的东西
  遮不住它。16 次 tap 手写展开而不是循环：`ANGLE` 会把阴影贴图的比较采样变成梯度指令，而循环次数在编译期
  不可见时编译器会把导数留成未定义（警告 X3595）。
- `GROUND_VS` / `GROUND_FS`：地面。查看器没有地面（只有一个可选的网格线），增强渲染在模型的落地点放一块
  看不见的平面，只在模型的阴影落到的地方压暗背景，别处什么都不画。
- `SURFACE_FS`：遮蔽的预通道。先用主相机把模型再画一遍，这时的片元着色器：深度照常写进深度附件，颜色附件
  写该点的法线（视空间）。
- `SCREEN_VS` / `OCCLUSION_FS` / `TEMPORAL_FS` / `FILTER_FS`：环境光遮蔽（地平线式，屏幕空间）。过点的每个
  方向上找周围表面抬升的角度（地平线），被抬到多高，这一方向上就少了多大一块天空；离点越远的表面算得越少。
  每帧只取两三个方向，方向逐像素、逐帧不同，所以单帧有噪声：按深度和法线在邻域里平均一次，再和上一帧在
  同一表面位置（重投影）留下的累积结果合起来，静止几帧后收敛为没有噪声的图。最后按画布的分辨率做一次不
  跨深度边缘的滤波，写进模型着色器读的贴图。

这些都不是游戏里的东西：游戏的着色器既没有地面，也没有遮蔽项。数值见 `enhancedRender`。注入的名字都以
`uEnh` / `_enh` 开头，避开 HLSLcc 生成的名字。

### 几个实现上的约定

- `TEMPORAL_FS` 的历史只在"同一个表面"处被采纳：按上一帧的 view-projection 找到这个表面位置，深度对得上
  才用，否则这一帧另起。历史逐 texel 判断，只丢掉失败的那些，所以轮廓边上（位置到一个 texel、深度到一条斜率）
  剩下的仍然可用。历史还被限制在这一帧邻域的取值范围里、并略微放宽（`OCCLUSION_SLACK = 0.2`）：阴影边缘处
  单帧的取值区间本身就宽得像噪声，卡死的话历史会跟着噪声跑而不是把它平均掉。0.2 是在喷火龙身上量的
  （2026-12-10）：画面静止时移动超过 0.01 的像素占 0.005%，取 0 时是 1.7%；遮挡物消失的阴影比这个量大得多，
  仍然会被切掉。
- 遮蔽衰减 `OCCLUSION_FALLOFF = 2`：表面离点越远越快停止遮挡，幂次作用在 `1 - (distance / radius)²` 上；1 会
  留一条长尾，2 把遮蔽收在接触和褶皱处。
- 噪声用 interleaved gradient noise（Jimenez，《Next Generation Post Processing in Call of Duty: Advanced
  Warfare》，2014）：每像素一个值，与邻居和前后帧都不同，不用贴图。
- 遮蔽缓冲的布局：红通道是点上方天空未被遮挡的比例（1 为全开），绿蓝是按 far 归一化的视深度（16 位）；绿蓝
  同时为 0 表示那里什么都没画。

---

<a id="shadow-map"></a>

## 阴影贴图（`enhance/shadowMap`）

从 `EnhancedRender` 里拆出来的第一块：只负责"阴影相机怎么摆、贴图怎么更新"，不关心模型从哪来——一个模型
（模型查看页）和一整条队伍（大小对比）用的是同一份。调用方给它一组投射体（`casters`）、一个球（中心 + 半径）
和光源方向；它渲染深度图，并把材质要采样的那几个 uniform 更新好。

深度贴图是阴影贴图，颜色贴图存同一深度的 8 位副本（软阴影滤波要读数值，比较采样器读不出来）。相机中心会
吸附到贴图纹素的格点上，模型移动时纹素不会爬动。尺寸 2048²，深度沿光方向取 4 个半径，法线偏移 1.5 纹素
（Unity 的 shadow normal bias 做法），深度偏移 0.5 纹素。

---

<a id="ground-shadow"></a>

## 地面阴影（`enhance/groundShadow`）

从 `EnhancedRender` 里拆出来的第二块：只负责"阴影落在哪儿、压暗多少"，接收面由调用方给——模型查看页没有
自己的地面，就用它铺的那块；大小对比的画面自己有地板，压暗就贴在那块地板上。

做法：一块 2×2 的平面，顶点着色器按 view-projection 把它铺到世界空间的落点上，片元着色器采样阴影贴图，算出
这一点的遮挡，写进 alpha（乘法混合：1 保持背景，小于 1 压暗）。它和宿主自己的地面是共面的，靠 `polygonOffset`
稳定地压在它上面，不抢深度。地面从落点向四周各伸出 3 个半径（`GROUND_REACH`）。

### 压暗多少（`groundFactor`）

游戏着色是 `lerp(shade, lit, L)`，所以正对光的受光面在阴影里保留 `1 - strength * (1 - shade)` 的光。背景没有
暗面色，直接取同一个比例在暗处几乎看不出来：亮度（CIE L*）是光度的立方根，同一比例在越暗的颜色上掉得越少。
所以这里匹配的是**亮度的跌幅**：背景掉掉的亮度和一块 `REFERENCE_LUMINANCE = 0.2` 的受光面一样多。

比参考色更亮的背景（大小对比那块浅色地板）只掉这么多、不再放大（增益 1），阴影就和模型自己的一样深，而不是
在亮面上淡掉；只有更暗的背景才放大，最多 `MAX_LIGHTNESS_GAIN = 4` 倍，否则同样的跌幅会直接消失。`strength` 是
阴影强度乘以地面朝向光的程度（游戏把阴影项按 N.L 缩放，所以一个表面有多亮就有多容易接到阴影）。

---

## 改动约定

- 注释用中文；大段设计说明写在这里，代码里只留摘要和 `见 docs/renderer.md#<anchor>`。
- 渲染数学与着色器逻辑改动要单独说明理由：这里记的都是"为什么是这个值"，改值请连同依据一起更新。
