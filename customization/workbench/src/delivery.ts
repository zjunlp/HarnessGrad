export type { Delivery } from "../server/delivery";

export const webLabel = (standalone: string, _project: string) => standalone;
export const projectLabel = (english: string, chinese: string) =>
  typeof window !== "undefined" && !/^zh\b/i.test(window.navigator.language) ? english : chinese;

export const projectRoot = "/work";
export const projectDisconnected = projectLabel(
  "The workbench disconnected. Reopen it from Console.",
  "工作台连接已中断。请返回 Console，重新打开工作台。",
);

export const projectWelcome = {
  emptyCopy: {
    title: projectLabel("What would you like to do?", "今天要完成什么任务？"),
    description: projectLabel(
      "Describe a task or add attachments. Conversations share project files. Open Files to download results.",
      "描述任务或添加附件。各会话共用项目文件，结果可在「文件」中下载。",
    ),
  },
  emptySuggestions: [
    {
      label: projectLabel("Explore components", "了解组件用法"),
      prompt: projectLabel(
        "Describe the installed components, the tasks they suit and one example I can try.",
        "请介绍本项目已安装的定制组件，说明各自适合哪些任务，并给一个可以直接尝试的例子。",
      ),
    },
    {
      label: projectLabel("Review project files", "梳理项目文件"),
      prompt: projectLabel(
        "Review the current project files. Summarize what is available and what is missing without changing any files.",
        "请先查看当前项目的文件，概括已有材料和需要补充的信息，暂时不要修改文件。",
      ),
    },
  ],
};
