/**
 * Real-time ADCIRC (fort.15) & SCHISM (param.nml) configuration validator and parameter reference.
 * Uses plain typography and Unicode math (zero raw Markdown or LaTeX syntax).
 */

export const MODEL_PARAM_DOCS = {
  adcirc: {
    DT: {
      name: "DT (时间步长, s)",
      summary: "显式浅水方程积分步长。须满足 CFL 稳定条件：Δt ≤ Δx / √(g·h)。",
      safeRange: "0.5s – 6.0s（精细近岸网格通常 ≤ 2.0s）",
    },
    RNDAY: {
      name: "RNDAY (模拟总天数)",
      summary: "模式运行总时长（天），风暴潮预报通常需包含至少 2 天预热 + 3~5 天过程。",
      safeRange: "1.0 – 30.0 天",
    },
    DRAMP: {
      name: "DRAMP (斜坡预热天数)",
      summary: "强迫场线性爬坡时间，防止初始激波震荡。须严格小于 RNDAY。",
      safeRange: "0.5 – 5.0 天且 DRAMP < RNDAY",
    },
    NOLIBF: {
      name: "NOLIBF (底摩擦方案)",
      summary: "0=线性，1=二次底摩擦，2=混合浅水二次底摩擦（近岸推荐 1 或 2）。",
      safeRange: "0 / 1 / 2",
    },
    NWS: {
      name: "NWS (风场/气压驱动模式)",
      summary: "0=无风，8=对称 Holland 参数台风，12=OWI 网格风场，20=广义不对称台风涡旋。",
      safeRange: "0, 8, 12, 19, 20",
    },
    IHOT: {
      name: "IHOT (热启动开关)",
      summary: "0=冷启动，67/68=二进制热启动文件，567/568=NetCDF 热启动。",
      safeRange: "0, 67, 68, 567, 568",
    },
  },
  schism: {
    dt: {
      name: "dt (时间步长, s)",
      summary: "SCHISM 采用半隐式欧拉-拉格朗日法，允许较大步长，但三维斜压近岸网格一般 60–150s。",
      safeRange: "30s – 180s",
    },
    rnday: {
      name: "rnday (模拟总天数)",
      summary: "模拟总时长（天），需为正数并覆盖完整潮周期。",
      safeRange: "1.0 – 365.0 天",
    },
    ihot: {
      name: "ihot (启动方式)",
      summary: "0=冷启动，1=热启动（从 hotstart.nc 继续），2=热启动并重置输出计数。",
      safeRange: "0 / 1 / 2",
    },
    nws: {
      name: "nws (大气强迫模式)",
      summary: "0=关闭，2=sflux 网格大气强迫（业务风暴潮与海温模拟推荐）。",
      safeRange: "0 / 2",
    },
    indvel: {
      name: "indvel (水平动量插值)",
      summary: "0=非结构网格 Shapiro/混合滤波（推荐，抑制棋盘震荡），1=传统线性。",
      safeRange: "0 / 1",
    },
    ihydraulics: {
      name: "ihydraulics (水工结构开关)",
      summary: "控制潮闸、防潮堤等局部水工建筑物模块（0=关闭，1=启用）。",
      safeRange: "0 / 1",
    },
  },
};

function parseKeyValues(text, modelKind) {
  const map = new Map();
  const lines = String(text || "").split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    const clean = rawLine.split("!")[0].trim();
    if (!clean || clean.startsWith("&") || clean === "/") return;
    if (modelKind === "schism") {
      const m = clean.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*([^\s,!]+)/);
      if (m) map.set(m[1].toLowerCase(), { raw: m[2], num: Number(m[2]), line: lineNo });
    } else {
      // ADCIRC fort.15 supports "VALUE ! KEY" or "KEY = VALUE"
      const eq = clean.match(/^([A-Z0-9_]+)\s*=\s*([^\s,!]+)/i);
      if (eq) {
        map.set(eq[1].toUpperCase(), { raw: eq[2], num: Number(eq[2]), line: lineNo });
        return;
      }
      const commentPart = rawLine.split("!")[1] || "";
      const firstToken = clean.split(/\s+/)[0];
      const keyMatch = commentPart.match(/\b(DT|RNDAY|DRAMP|NOLIBF|NWS|IHOT|STATIM|REFTIM|TAU0)\b/i);
      if (keyMatch && firstToken) {
        map.set(keyMatch[1].toUpperCase(), { raw: firstToken, num: Number(firstToken), line: lineNo });
      }
    }
  });
  return map;
}

export function validateOceanModelConfig(modelKind, text) {
  const kind = modelKind === "schism" ? "schism" : "adcirc";
  const kv = parseKeyValues(text, kind);
  const checks = [];

  if (kind === "adcirc") {
    const dt = kv.get("DT");
    const rnday = kv.get("RNDAY");
    const dramp = kv.get("DRAMP");
    const nolibf = kv.get("NOLIBF");
    const nws = kv.get("NWS");
    const ihot = kv.get("IHOT");

    if (!dt || !Number.isFinite(dt.num) || dt.num <= 0) {
      checks.push({
        id: "adcirc-dt-missing",
        param: "DT",
        severity: "red",
        title: "缺少有效时间步长 DT",
        detail: "fort.15 必须设置正数 DT（秒），否则 ADCIRC 启动即报错。",
        suggestion: "设置 DT = 2.0（精细近岸网格建议 1.0–2.0s）。",
      });
    } else if (dt.num > 10) {
      checks.push({
        id: "adcirc-dt-cfl",
        param: "DT",
        severity: "red",
        title: `时间步长 DT = ${dt.num}s 极可能违背 CFL 稳定条件`,
        detail: "显式浅水方程要求 Δt ≤ Δx / √(g·h)；近岸 100m 网格下 DT > 10s 会迅速发散崩溃。",
        suggestion: "将 DT 降至 2.0s（或按最小单元尺度计算安全步长）。",
      });
    } else if (dt.num > 4) {
      checks.push({
        id: "adcirc-dt-warn",
        param: "DT",
        severity: "amber",
        title: `时间步长 DT = ${dt.num}s 偏大`,
        detail: "深海区域可能稳定，但高分辨率河口/港口单元建议进一步校核 CFL。",
        suggestion: "若存在 < 150m 单元，建议降至 2.0s。",
      });
    } else {
      checks.push({
        id: "adcirc-dt-ok",
        param: "DT",
        severity: "green",
        title: `时间步长 DT = ${dt.num}s 符合常规近岸 CFL 范围`,
        detail: "处于标准显式近岸网格安全区间内。",
        suggestion: "",
      });
    }

    if (!rnday || !Number.isFinite(rnday.num) || rnday.num <= 0) {
      checks.push({
        id: "adcirc-rnday-missing",
        param: "RNDAY",
        severity: "red",
        title: "模拟天数 RNDAY 缺失或非法",
        detail: "RNDAY 必须为正数（天）。",
        suggestion: "例如设置 RNDAY = 5.0。",
      });
    } else {
      checks.push({
        id: "adcirc-rnday-ok",
        param: "RNDAY",
        severity: "green",
        title: `模拟时长 RNDAY = ${rnday.num} 天`,
        detail: "可覆盖完整多日潮汐与增水过程。",
        suggestion: "",
      });
    }

    if (dramp && rnday && Number.isFinite(dramp.num) && Number.isFinite(rnday.num)) {
      if (dramp.num >= rnday.num) {
        checks.push({
          id: "adcirc-dramp-ge-rnday",
          param: "DRAMP",
          severity: "red",
          title: `预热时长 DRAMP (${dramp.num}d) ≥ 模拟总长 RNDAY (${rnday.num}d)`,
          detail: "强迫场在模拟结束前尚未完全爬坡到 100%，会导致潮位与增水结果系统性偏低。",
          suggestion: `将 DRAMP 调整为小于 RNDAY（例如 ${Math.min(2.0, Number((rnday.num * 0.4).toFixed(1)))} 天）。`,
        });
      } else if (dramp.num < 0.5 && (!ihot || ihot.num === 0)) {
        checks.push({
          id: "adcirc-dramp-short",
          param: "DRAMP",
          severity: "amber",
          title: `冷启动预热 DRAMP = ${dramp.num} 天偏短`,
          detail: "冷启动（IHOT = 0）时过短预热容易诱发初始重力波震荡。",
          suggestion: "冷启动建议 DRAMP ≥ 1.0–2.0 天。",
        });
      } else {
        checks.push({
          id: "adcirc-dramp-ok",
          param: "DRAMP",
          severity: "green",
          title: `斜坡预热 DRAMP = ${dramp.num} 天合理`,
          detail: "可平稳建立背景潮波场。",
          suggestion: "",
        });
      }
    }

    if (nolibf && ![0, 1, 2].includes(nolibf.num)) {
      checks.push({
        id: "adcirc-nolibf-bad",
        param: "NOLIBF",
        severity: "red",
        title: `底摩擦方案 NOLIBF = ${nolibf.raw} 非法`,
        detail: "ADCIRC 仅支持 0（线性）、1（二次）或 2（浅水混合二次）。",
        suggestion: "近岸风暴潮推荐使用 NOLIBF = 1 或 2。",
      });
    } else if (nolibf) {
      checks.push({
        id: "adcirc-nolibf-ok",
        param: "NOLIBF",
        severity: "green",
        title: `底摩擦方案 NOLIBF = ${nolibf.num} 合法`,
        detail: nolibf.num >= 1 ? "已启用非线性二次底摩擦。" : "使用线性底摩擦。",
        suggestion: "",
      });
    }

    if (nws && !Number.isFinite(nws.num)) {
      checks.push({
        id: "adcirc-nws-bad",
        param: "NWS",
        severity: "red",
        title: "气象强迫参数 NWS 不是合法整数",
        detail: "NWS 控制风场和气压输入格式。",
        suggestion: "风暴潮可设 NWS = 8（Holland）或 12（OWI）。",
      });
    } else if (nws) {
      checks.push({
        id: "adcirc-nws-ok",
        param: "NWS",
        severity: nws.num === 0 ? "amber" : "green",
        title: `大气强迫模式 NWS = ${nws.num}`,
        detail: nws.num === 0 ? "当前为纯天文潮模式（未开启风场与气压增水）。" : "已启用台风/网格大气强迫。",
        suggestion: nws.num === 0 ? "若做风暴潮模拟，请改为 NWS = 8 或 12。" : "",
      });
    }
  } else {
    const dt = kv.get("dt");
    const rnday = kv.get("rnday");
    const ihot = kv.get("ihot");
    const nws = kv.get("nws");
    const indvel = kv.get("indvel");

    if (!dt || !Number.isFinite(dt.num) || dt.num <= 0) {
      checks.push({
        id: "schism-dt-missing",
        param: "dt",
        severity: "red",
        title: "缺少有效时间步长 dt",
        detail: "param.nml 中 &CORE 段必须设置正数 dt（秒）。",
        suggestion: "典型近岸/河口三维设置 dt = 120.0。",
      });
    } else if (dt.num > 300) {
      checks.push({
        id: "schism-dt-high",
        param: "dt",
        severity: "red",
        title: `时间步长 dt = ${dt.num}s 超过安全上限`,
        detail: "尽管 SCHISM 半隐式无条件稳定，但步长 > 300s 会造成严重数值耗散与输运失真。",
        suggestion: "建议调回 90–150s。",
      });
    } else {
      checks.push({
        id: "schism-dt-ok",
        param: "dt",
        severity: "green",
        title: `时间步长 dt = ${dt.num}s 合理`,
        detail: "符合 SCHISM 半隐式近岸高精度步长范围。",
        suggestion: "",
      });
    }

    if (!rnday || !Number.isFinite(rnday.num) || rnday.num <= 0) {
      checks.push({
        id: "schism-rnday-bad",
        param: "rnday",
        severity: "red",
        title: "模拟时长 rnday 缺失或非正数",
        detail: "必须为正实数（天）。",
        suggestion: "设置 rnday = 7.0。",
      });
    } else {
      checks.push({
        id: "schism-rnday-ok",
        param: "rnday",
        severity: "green",
        title: `模拟时长 rnday = ${rnday.num} 天`,
        detail: "时长设置合法。",
        suggestion: "",
      });
    }

    if (ihot && ![0, 1, 2].includes(ihot.num)) {
      checks.push({
        id: "schism-ihot-bad",
        param: "ihot",
        severity: "red",
        title: `启动开关 ihot = ${ihot.raw} 非法`,
        detail: "仅支持 0（冷启动）、1 或 2（热启动）。",
        suggestion: "首次运行请设为 ihot = 0。",
      });
    } else if (ihot) {
      checks.push({
        id: "schism-ihot-ok",
        param: "ihot",
        severity: "green",
        title: `启动模式 ihot = ${ihot.num}`,
        detail: ihot.num === 0 ? "冷启动配置正常。" : "热启动配置（需确保存在 hotstart.nc）。",
        suggestion: "",
      });
    }

    if (indvel && indvel.num === 1) {
      checks.push({
        id: "schism-indvel-warn",
        param: "indvel",
        severity: "amber",
        title: "indvel = 1 可能在急变地形处引入速度震荡",
        detail: "SCHISM 业务规范推荐使用 indvel = 0 配合 Shapiro 滤波。",
        suggestion: "可改为 indvel = 0。",
      });
    } else if (indvel) {
      checks.push({
        id: "schism-indvel-ok",
        param: "indvel",
        severity: "green",
        title: "水平动量方案 indvel = 0（推荐）",
        detail: "已采用高稳定度非结构网格速度插值。",
        suggestion: "",
      });
    }

    if (nws) {
      checks.push({
        id: "schism-nws-ok",
        param: "nws",
        severity: nws.num === 2 ? "green" : "amber",
        title: `大气强迫 nws = ${nws.num}`,
        detail: nws.num === 2 ? "已启用 sflux 网格大气强迫。" : "未启用 sflux 大气强迫（仅纯潮位/径流）。",
        suggestion: nws.num !== 2 ? "风暴潮/海气耦合模拟建议设为 nws = 2。" : "",
      });
    }
  }

  const summary = {
    red: checks.filter((c) => c.severity === "red").length,
    amber: checks.filter((c) => c.severity === "amber").length,
    green: checks.filter((c) => c.severity === "green").length,
  };
  return {
    modelKind: kind,
    summary,
    status: summary.red > 0 ? "fail" : summary.amber > 0 ? "warn" : "pass",
    parsedParams: Object.fromEntries([...kv.entries()].map(([k, v]) => [k, v.raw])),
    checks,
  };
}
