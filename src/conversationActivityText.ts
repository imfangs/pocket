import type { RuntimeFeedback } from "./conversationRuntimeActivity.ts";
import { sourceTranslation, type DisplayTranslator } from "./displayTranslation.ts";

const operationText = {
  command: "命令运行{{time}} · 未返回",
  tool: "工具运行{{time}} · 未返回",
  file: "文件处理{{time}} · 未返回",
  delegation: "子会话运行{{time}} · 未返回",
};
const validAge = (age: number | null): age is number => typeof age === "number" && Number.isFinite(age) && age >= 0;
const duration = (age: number | null, translate: DisplayTranslator) => !validAge(age) ? translate("时间未知")
  : age < 60000 ? translate("不到1分钟") : age < 3600000
    ? translate("{{count}}分钟", { count: Math.floor(age / 60000) }) : translate("{{count}}小时", { count: Math.floor(age / 3600000) });
const ago = (age: number | null, translate: DisplayTranslator) => !validAge(age) ? translate("时间未知")
  : age < 60000 ? translate("刚刚") : translate("{{time}}前", { time: duration(age, translate) });

export function conversationActivityText(feedback: RuntimeFeedback, translate: DisplayTranslator = sourceTranslation) {
  const title = translate("最近核对：{{time}}", { time: ago(feedback.confirmedAgeMs, translate) });
  if (feedback.state === "unconfirmed" || feedback.detail === "confirmed") return {
    primary: translate("状态待核对"), reply: translate("上次确认：{{time}}", { time: ago(feedback.confirmedAgeMs, translate) }), title,
  };
  const primary = feedback.detail === "operation" && feedback.operation && Object.prototype.hasOwnProperty.call(operationText, feedback.operation)
    ? translate(operationText[feedback.operation], { time: duration(feedback.ageMs, translate) })
    : !validAge(feedback.ageMs) ? translate("暂无动作时间记录")
      : feedback.ageMs >= 60000 ? translate("{{time}}未见新动作", { time: duration(feedback.ageMs, translate) })
        : translate(feedback.hasAction === true ? "刚有新动作" : "等待新动作");
  const distinctReply = validAge(feedback.messageAgeMs) && feedback.messageAgeMs >= 60000 &&
    (!validAge(feedback.ageMs) || Math.abs(feedback.messageAgeMs - feedback.ageMs) >= 60000);
  return { primary, reply: distinctReply ? translate("最近回复{{time}}", { time: ago(feedback.messageAgeMs, translate) }) : undefined, title };
}
