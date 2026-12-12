import { Fragment, type ReactNode } from "react";

/** Fills `{name}` placeholders of a dictionary sentence with nodes (for example links). */
export default function LinkedText({ template, parts }: { template: string; parts: Record<string, ReactNode> }) {
  return <>{template.split(/(\{\w+\})/).map((chunk, index) => {
    const name = /^\{(\w+)\}$/.exec(chunk)?.[1];
    return <Fragment key={index}>{name && name in parts ? parts[name] : chunk}</Fragment>;
  })}</>;
}
