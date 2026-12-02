# 复用空间任务的动作时间线

[桌面搬运](index.html)将当前方案投影成“出发、抓取、运送、交付”四个阶段。其他领域可以提供自己的阶段名称，例如巡检任务的“出站、采样、返回”。组件只接收展示数据，通过回调把操作交还给领域工作台。

在本地页面加载 [timeline.css](timeline.css) 和 [timeline.js](timeline.js)，准备一个空的 `<section id="route-timeline"></section>`。挂载后，每次数据或播放状态变化时调用 `update`。

```js
const timeline = SpatialTimeline.mount(document.querySelector("#route-timeline"), {
  title: "巡检时间线",
  onSeek: frame => setPreviewFrame(frame),
  onTogglePlay: () => togglePreviewClock()
});

timeline.update({
  total: 8, frame: 3,
  stages: [
    {step: 0, label: "出站", detail: "基站"},
    {step: 3, label: "采样", detail: "站点 A"},
    {step: 8, label: "返回", detail: "基站"}
  ],
  description: "采样 · 站点 A",
  playing: false, locked: false
});
```

`total` 是最大帧号，帧从 0 开始。阶段按 `step` 升序排列，`detail` 可省略。点击阶段或拖动滑块会触发 `onSeek(frame)`，播放按钮会触发 `onTogglePlay()`。宿主实现这两个回调、推进时钟并回传当前帧。`locked: true` 会在实际执行期间锁住预演控件，`total: 0` 用于无计划状态。多个实例会自动生成独立的表单与无障碍标签 ID。
