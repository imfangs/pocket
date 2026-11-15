import type { RuntimeFeedback, ActionLabel } from "./conversationRuntimeActivity.ts";
import { sourceTranslation, type DisplayTranslator } from "./displayTranslation.ts";

const validAge = (age: number | null): age is number => typeof age === "number" && Number.isFinite(age) && age >= 0;
const duration = (age: number | null, translate: DisplayTranslator) => !validAge(age) ? translate("时间未知")
  : age < 60000 ? translate("不到1分钟") : age < 3600000
    ? translate("{{count}}分钟", { count: Math.floor(age / 60000) }) : translate("{{count}}小时", { count: Math.floor(age / 3600000) });
const ago = (age: number | null, translate: DisplayTranslator) => !validAge(age) ? translate("时间未知")
  : age < 60000 ? translate("刚刚") : translate("{{time}}前", { time: duration(age, translate) });
const actionNames: Record<ActionLabel, string> = { command: "执行命令", build: "构建应用", test: "运行测试", read: "读取文件",
  search: "搜索资料", check: "检查状态", install: "安装依赖", "git-status": "查看代码状态", "git-commit": "提交代码", "git-publish": "发布代码",
  tool: "调用工具", file: "修改文件", delegation: "处理子任务", message: "更新回复", render: "渲染预览" };

export function conversationActivityText(feedback: RuntimeFeedback, translate: DisplayTranslator = sourceTranslation) {
  const title = translate("最近核对：{{time}}", { time: ago(feedback.confirmedAgeMs, translate) });
  if (feedback.state === "unconfirmed" || feedback.detail === "confirmed") return {
    primary: translate("状态待核对"), reply: translate("上次确认：{{time}}", { time: ago(feedback.confirmedAgeMs, translate) }), title,
  };
  const latest = feedback.latestAction;
  let description = translate("等待新的进展");
  if (latest && validAge(latest.ageMs)) {
    const name = translate(actionNames[latest.label]);
    description = latest.label === "message" && latest.summary ? latest.summary
      : latest.state === "started" ? translate("开始{{action}}", { action: name })
        : latest.state === "completed" ? translate("{{action}}已结束", { action: name })
          : latest.state === "failed" ? translate("{{action}}返回错误", { action: name })
            : translate("{{action}}有更新", { action: name });
    return { primary: description, time: ago(latest.ageMs, translate), reply: undefined, title };
  }
  return { primary: description, time: undefined, reply: undefined, title };
}
