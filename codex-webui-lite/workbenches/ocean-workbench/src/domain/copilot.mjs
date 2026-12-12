/**
 * Dynamic Context-Aware Co-Pilot Action Engine.
 * Replaces static single-button patterns with 3 real-time actions adapted to
 * the active workspace, selected domain object, and live diagnostic conditions.
 */

export function buildContextualActions(store) {
  const { state } = store;
  const rev = state.revision;

  if (state.activeTab === "map") {
    const st = store.selectedStation();
    const comp = store.nearestCompanion(st);
    const basin = store.basins.find((b) => b.id === state.map.basinId);
    const actions = [];
    if (st?.network === "tide") {
      actions.push({
        id: "map-flood",
        primary: true,
        label: `评估 ${st.zhName} 潮位与淹水风险`,
        prompt: `请调用 ocean_inspect_workspace(scope="map") 读取当前选中的验潮站 ${st.zhName} (${st.id}，基准 ${st.datum}，数据模式 ${state.map.sourceMode}，revision=${rev})，结合 coops-mcp 与 stofs-mcp 分析实测与天文潮残差并评估轻度淹水风险。`,
      });
      if (comp) {
        actions.push({
          id: "map-compare-buoy",
          label: `对比外海浮标 ${comp.id} (${comp.distanceKm}km)`,
          prompt: `请结合 coops-mcp 与 ndbc-mcp 对比验潮站 ${st.zhName}(${st.id}) 与最近外海浮标 ${comp.zhName}(${comp.id}，相距约 ${comp.distanceKm}km) 的同步水位、风浪与气压驱动关系（revision=${rev}）。`,
        });
      }
      actions.push({
        id: "map-erddap",
        label: `检索 ${basin?.name?.split(" ")[0] || "本海区"} 周边数据`,
        prompt: `请调用 erddap-mcp 与 usgs-mcp 检索 ${st.zhName} (${st.lat.toFixed(2)}N, ${st.lon.toFixed(2)}E) 周边可用的海洋与河口观测数据集，并用 ocean_publish_overlay 将重点测站标注到海图上（expectedRevision=${rev}）。`,
      });
    } else if (st) {
      actions.push({
        id: "buoy-seastate",
        primary: true,
        label: `研判浮标 ${st.id} 风浪与航行安全`,
        prompt: `请调用 ocean_inspect_workspace(scope="map") 读取浮标 ${st.zhName} (${st.id}，revision=${rev})，结合 ndbc-mcp、ww3-mcp 与 winds-mcp 分析涌浪/风浪结构、未来 24h 浪高趋势及海上作业安全等级。`,
      });
      if (comp) {
        actions.push({
          id: "buoy-compare-tide",
          label: `联动沿岸站 ${comp.zhName}`,
          prompt: `请对比外海浮标 ${st.id} 与最近沿岸验潮站 ${comp.zhName}(${comp.id}，${comp.distanceKm}km) 的同步风浪与增水响应（revision=${rev}）。`,
        });
      }
      actions.push({
        id: "buoy-forecast",
        label: "核对 WW3 / RTOFS 预报",
        prompt: `请调用 ww3-mcp 与 rtofs-mcp 获取浮标 ${st.id} (${st.lat.toFixed(2)}N, ${st.lon.toFixed(2)}E) 附近海浪与海温预报并对比实测偏差（revision=${rev}）。`,
      });
    }
    return actions.slice(0, 3);
  }

  if (state.activeTab === "qc") {
    const a = state.qc.analysis;
    const selRec = a?.records.find((r) => r.recordIndex === state.qc.selectedRecordIndex);
    const selGap = a?.gaps.find((g) => g.id === state.qc.selectedGapId);
    const actions = [];
    if (selRec) {
      actions.push({
        id: "qc-selected",
        primary: true,
        label: `复核选中测点 #${selRec.recordIndex}`,
        prompt: `请用 ocean_inspect_workspace(scope="qc") 核查记录 #${selRec.recordIndex}（time="${selRec.rawTime}", level="${selRec.rawLevel}", residual=${selRec.residual ?? "null"}, QARTOD=${selRec.qartodFlag}, issues=[${selRec.issues.join(", ")}], revision=${rev}），若确认失效请调用 ocean_qc_mutate 执行剔除（expectedRevision=${rev}）。`,
      });
    } else if (selGap) {
      actions.push({
        id: "qc-gap",
        primary: true,
        label: `评估选中断档 (${selGap.seconds}s)`,
        prompt: `请评估潮位序列中的通信断档 ${selGap.from} → ${selGap.to}（${selGap.seconds}s，revision=${rev}），依据 ocean-water-level-qc 规范说明为何应保持不插值并补充复核建议。`,
      });
    } else {
      const failCount = (a?.oceanography.qartodCounts[4] || 0) + (a?.oceanography.qartodCounts[9] || 0);
      actions.push({
        id: "qc-audit-all",
        primary: true,
        label: failCount ? `逐项复核 ${failCount} 条严重异常` : "生成完整 QARTOD 质控结论",
        prompt: `请调用 ocean_inspect_workspace(scope="qc") 读取当前潮位质控台（station=${state.qc.station || "unknown"}, file=${state.qc.fileName}, unit=${state.qc.unit}, datum=${state.qc.datum}, revision=${rev}），按 ocean-water-level-qc 与 IOOS QARTOD 标准复核全部 FAIL/SUSPECT 测点，并对确认失效项调用 ocean_qc_mutate 剔除。`,
      });
    }
    if (state.qc.datum === "unknown" || state.qc.unit === "unknown") {
      actions.push({
        id: "qc-datum-fix",
        label: "核查未知单位/基准面",
        prompt: `当前潮位序列存在未知元数据（unit=${state.qc.unit}, datum=${state.qc.datum}, revision=${rev}），请结合 vdatum-mcp 与站点元数据核实并调用 ocean_qc_mutate(action="configure") 补全。`,
      });
    } else {
      actions.push({
        id: "qc-flatline",
        label: "核查传感器卡死与残差突刺",
        prompt: `请分析当前潮位序列的 M2/K1 天文潮残差突刺与连续等值传感器卡死（flat-line）时段（station=${state.qc.station}, revision=${rev}），区分真实气象增水与仪器故障。`,
      });
    }
    actions.push({
      id: "qc-report-json",
      label: "输出结构化复核纪要",
      prompt: `请基于 ocean_inspect_workspace(scope="qc") 的原始与清洁统计输出完整海洋质控复核报告，并附带 \`\`\`domain-artifact JSON 摘要供工作台归档（revision=${rev}）。`,
    });
    return actions.slice(0, 3);
  }

  if (state.activeTab === "storm") {
    const storm = state.storm.storms.find((s) => s.id === state.storm.selectedStormId) || state.storm.storms[0];
    const node = storm.track.find((n) => n.id === state.storm.selectedNodeId) || storm.track[storm.track.length - 1];
    return [
      {
        id: "storm-node",
        primary: true,
        label: `研判节点 ${node.time} (${node.cat}) 强度演变`,
        prompt: `请调用 ocean_inspect_workspace(scope="storm") 读取 ${storm.name} 节点 ${node.id}（${node.time}, ${node.lat}N/${node.lon}E, ${node.windKt}kt, ${node.pressureHpa}hPa, revision=${rev}），结合 nhc-mcp 与 recon-mcp 分析快速增强风险与移向变化。`,
      },
      {
        id: "storm-surge",
        label: "核验 STOFS 风暴潮增水",
        prompt: `请结合 stofs-mcp、coops-mcp 与 usgs-mcp 对比 ${storm.stofsSummary.targetStation} 的风暴潮峰值预报（${storm.stofsSummary.peakSurgeM}m）与沿岸淹水安全裕度（revision=${rev}）。`,
      },
      {
        id: "storm-goes",
        label: `解读 GOES ${state.storm.goesBand} 云图`,
        prompt: `请调用 goes-mcp 检索当前扇区（${state.storm.goesSector}）的 ${state.storm.goesBand} 卫星云图并解读台风眼墙与螺旋雨带对流结构（revision=${rev}）。`,
      },
    ];
  }

  if (state.activeTab === "profile") {
    const fl = state.profile.floats.find((f) => f.id === state.profile.selectedFloatId) || state.profile.floats[0];
    const vd = state.profile.vdatumResult;
    return [
      {
        id: "argo-analyze",
        primary: true,
        label: `分析 ${fl.id} ${state.profile.selectedDepthM}m 水团结构`,
        prompt: `请调用 ocean_inspect_workspace(scope="profile") 并结合 argo skill 与 rtofs-mcp / ofs-mcp 分析浮标 ${fl.id}（${fl.lat}N, ${fl.lon}E，当前关注水深 ${state.profile.selectedDepthM}m，混合层 ${state.profile.analysis?.mixedLayerDepthM ?? "—"}m，revision=${rev}）的温跃层与水团来源。`,
      },
      {
        id: "vdatum-verify",
        label: `用 vdatum-mcp 核验 ${vd?.fromDatum}→${vd?.toDatum}`,
        prompt: `请调用 vdatum-mcp 核验 ${vd?.station.name} 高程 ${vd?.input}m 从 ${vd?.fromDatum} 转换至 ${vd?.toDatum} 的精确垂直基准偏移（当前本地换算 ${vd?.converted}m，偏移 ${vd?.shift}m，revision=${rev}）。`,
      },
      {
        id: "argo-erddap",
        label: "检索附近新剖面并绘图",
        prompt: `请调用 erddap-mcp 或 argo skill 检索 ${fl.lat}N/${fl.lon}E 附近最新温盐深剖面，并通过 ocean_publish_overlay 推送到剖面工作台对比（expectedRevision=${rev}）。`,
      },
    ];
  }

  // Tab 5: model
  const val = state.model.validation;
  const redIssue = val?.checks.find((c) => c.severity === "red");
  const modelName = state.model.activeModel.toUpperCase();
  const mcpName = state.model.activeModel === "adcirc" ? "adcirc-mcp" : "schism-mcp";
  return [
    redIssue
      ? {
          id: "model-autofix-red",
          primary: true,
          label: `修复红灯错误：${redIssue.param}`,
          prompt: `请调用 ocean_inspect_workspace(scope="model") 读取当前 ${modelName} 配置，结合 ${mcpName} 诊断红灯规则「${redIssue.title}」（${redIssue.detail}），并通过 ocean_update_model_config 提交修复后的配置 Diff 供我审批（expectedRevision=${rev}）。`,
        }
      : {
          id: "model-full-review",
          primary: true,
          label: `全面体检 ${modelName} 物理配置`,
          prompt: `请调用 ocean_inspect_workspace(scope="model") 与 ${mcpName} 全面复核当前 ${modelName} 参数配置并提出优化建议（revision=${rev}）。`,
        },
    {
      id: "model-coupling",
      label: "联调风暴潮边界强迫",
      prompt: `请结合 stofs-mcp、rtofs-mcp 与 ${mcpName} 检查当前 ${modelName} 模拟时长与大气/开边界强迫衔接方案（revision=${rev}）。`,
    },
    {
      id: "model-mcp-synth",
      label: "汇总全部 MCP 实时回执",
      prompt: `请调用 ocean_list_capabilities 与 ocean_inspect_workspace(scope="overview") 综合当前会话中所有海洋 MCP 回执，输出一份跨模块海况与模式综合研判（revision=${rev}）。`,
    },
  ];
}
