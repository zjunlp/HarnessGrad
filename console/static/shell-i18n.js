window.HG_SHELL_I18N = {
  zh: { language:'语言', auto:'自动（浏览器）', languageHint:'切换后重新加载页面并保留当前地址，未保存的输入会丢失。', settings:'设置', close:'关闭', general:'通用设置', models:'模型', appearance:'外观', appearanceHint:'跟随系统会读操作系统的深浅色', light:'浅色', dark:'深色', system:'跟随系统', font:'字号', fontHint:'只影响控制台的正文，不影响曲线图', assistantHint:'造环境 / 改 harness 时帮忙的模型', configured:'已配置（留空 = 不修改）', urlHidden:'已配置地址已隐藏（留空保留）', test:'测试连接', testing:'测试中…', available:'可用，{count} 个模型', failed:'失败（原始错误）：', unknown:'未知', save:'保存', saved:'已保存', saveFailed:'保存失败', resize:'拖动调整侧栏宽度', modes:'工作模式', api:'控制台 API', offline:'API 不可达', platform:'平台', optimize:'优化 Harness', build:'领域定制', observe:'观察', evidence:'证据导出', runs:'实验', trace:'轨迹', version:'版本', act:'动手', edit:'编辑', launch:'启动', submit:'评测', environment:'环境', scenarios:'场景', draft:'经验构建', import:'导入', connect:'衔接', goOptimize:'去优化 Harness' },
  en: { language:'Language', auto:'Automatic (browser)', languageHint:'Changing language reloads this page. The address is kept, but unsaved input is lost.', settings:'Settings', close:'Close', general:'General', models:'Models', appearance:'Appearance', appearanceHint:'System follows the operating system color scheme', light:'Light', dark:'Dark', system:'System', font:'Font size', fontHint:'Only affects console text, not charts', assistantHint:'Model used to help build environments or edit harnesses', configured:'Configured (leave blank to keep)', urlHidden:'Configured URL hidden (leave blank to keep)', test:'Test connection', testing:'Testing…', available:'Available, {count} models', failed:'Failed (original error): ', unknown:'Unknown', save:'Save', saved:'Saved', saveFailed:'Save failed', resize:'Drag to resize sidebar', modes:'Work mode', api:'Console API', offline:'API unreachable', platform:'Platform', optimize:'Optimize Harness', build:'Domain Customization', observe:'Observe', evidence:'Evidence export', runs:'Runs', trace:'Trace', version:'Version', act:'Act', edit:'Edit', launch:'Launch', submit:'Evaluate', environment:'Environment', scenarios:'Scenarios', draft:'Experience Building', import:'Import', connect:'Connect', goOptimize:'Go to Optimize Harness' }
};

Object.assign(window.HG_SHELL_I18N.en, {
  runWorkflow:'Run experiments', customizeWorkflow:'Customize a harness', testTimeEvolving:'Test-time evolving',
  personalPageTitle:'HarnessGrad · Test-time evolving',
  bundles:'Task bundles', editHarness:'Edit a harness', personalOverview:'Personal workspace',
  personalStart:'Local quick start', personalLead:'Turn session feedback into a change you can review.',
  personalIntro:'The personal workspace runs as a separate service on your computer.',
  personalEvidence:'Review session evidence', personalProposal:'Prepare a scoped proposal',
  personalReview:'Inspect the change', personalDemo:'See the Xiao Lü example',
  personalSteps:'Start the workspace', personalPaths:'Choose an existing project and a separate local state directory.',
  personalOpen:'Open the loopback URL printed in the terminal and select its connection file. The synthetic example makes no model calls.',
  personalGuide:'Personal evolution guide', desktopGuide:'Desktop setup guide', runsIntro:'Inspect runs, their curves and the evidence behind each round.',
  domainIntro:'Build or import a task bundle for your domain.',
  domainTaskPlaceholder:'Task: …\nMaterials: …\nAcceptance criteria: …', domainGuide:'Customization guide', publicScienceWorld:'Published ScienceWorld results'
});
Object.assign(window.HG_SHELL_I18N.zh, {
  runWorkflow:'运行实验', customizeWorkflow:'定制 Harness', testTimeEvolving:'测试时演化',
  personalPageTitle:'HarnessGrad · 测试时演化',
  bundles:'任务包', editHarness:'编辑 Harness', personalOverview:'个人工作台',
  personalStart:'本机快速入门', personalLead:'把会话反馈变成可审阅的改动。',
  personalIntro:'个人工作台在你的电脑上作为独立服务运行。',
  personalEvidence:'查看会话证据', personalProposal:'生成限定作用域的提案',
  personalReview:'审阅改动', personalDemo:'查看小绿示例',
  personalSteps:'启动工作台', personalPaths:'选择一个已有项目，以及独立的本机状态目录。',
  personalOpen:'打开终端输出的本机地址，并选择对应连接文件。合成示例不调用模型。',
  personalGuide:'个人进化指南', desktopGuide:'桌面端安装指南', runsIntro:'查看运行、曲线及每轮结果的证据。',
  domainIntro:'为你的领域构建或导入任务包。',
  domainTaskPlaceholder:'任务：……\n材料：……\n判定：……', domainGuide:'定制指南', publicScienceWorld:'ScienceWorld 公开结果'
});
