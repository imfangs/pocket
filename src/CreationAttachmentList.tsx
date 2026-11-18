import { AppIcon } from "./ui/AppIcon";
import { X } from "lucide-react";
import { t, useLocale } from "./i18n";
import { DraftPreview } from "./AttachmentList";
import { attachmentSize, type DraftAttachment } from "./attachments";

export default function CreationAttachmentList({ items, disabled, onRemove }: {
  items: readonly DraftAttachment[]; disabled: boolean; onRemove: (id: string) => void;
}) {
  useLocale();
  if (!items.length) return null;
  return <section className="draft-attachments creation-attachments" aria-label={t("待发送附件")}>
    {items.map(item => <div key={item.id} className="attachment-card attachment-draft" data-attachment-id={item.id}>
      <DraftPreview item={item} />
      <span className="attachment-details"><span className="attachment-name" title={item.name}>{item.name}</span>
        <small>{attachmentSize(item.size)}</small></span>
      <div className="attachment-controls"><button type="button" disabled={disabled}
        aria-label={t("移除附件 {{value0}}", { value0: item.name })} onClick={() => onRemove(item.id)}>
        <AppIcon icon={X} kind="action" aria-hidden="true" /></button></div>
    </div>)}
  </section>;
}
