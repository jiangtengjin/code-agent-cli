import { Text } from "ink";
import { memo } from "react";
import { renderMarkdown } from "../../utils/markdown.js";

export const AssistantMessage = memo(function AssistantMessage({
  text,
  color,
}: {
  text: string;
  color: boolean;
}) {
  return <Text>{renderMarkdown(text, { color })}</Text>;
});
