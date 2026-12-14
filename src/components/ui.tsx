/** Small shared controls: segmented buttons, switches, panel shell, copy button. */
import { Check, Copy, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { FWA_COLOR } from '../data/carriers';
import { copyText } from '../utils/format';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

export function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}): ReactNode {
  return (
    <div
      className={`segmented segmented--${props.size ?? 'md'} ${props.className ?? ''}`}
      role="group"
      aria-label={props.label}
    >
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          className="segmented__item"
          aria-pressed={option.value === props.value}
          disabled={option.disabled}
          title={option.title}
          onClick={() => props.onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Switch(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
}): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      title={props.title}
      aria-checked={props.checked}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    >
      <span className="switch__track" aria-hidden="true">
        <span className="switch__thumb" />
      </span>
      <span className="switch__label">{props.label}</span>
    </button>
  );
}

export function Spinner(props: { label?: string }): ReactNode {
  return <span className="spinner" role="status" aria-label={props.label ?? 'Loading'} />;
}

export function CloseButton(props: { label: string; onClick: () => void }): ReactNode {
  return (
    <button type="button" className="icon-btn" aria-label={props.label} title={props.label} onClick={props.onClick}>
      <X size={18} aria-hidden="true" />
    </button>
  );
}

/** Monospace value with a copy affordance. */
export function CopyValue(props: { value: string; label: string }): ReactNode {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className="copy-value"
      aria-label={`${props.label}: ${props.value}. Copy`}
      title="Copy"
      onClick={async () => {
        if (!(await copyText(props.value))) return;
        setCopied(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      }}
    >
      <span className="num">{props.value}</span>
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      <span className="sr-only" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
    </button>
  );
}

/** Right-hand panel shell; a bottom sheet on narrow screens. */
export function Drawer(props: {
  label: string;
  header: ReactNode;
  children: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <aside className={`drawer ${props.className ?? ''}`} aria-label={props.label}>
      <header className="drawer__header">{props.header}</header>
      <div className="drawer__body">{props.children}</div>
    </aside>
  );
}

export function CarrierDot(props: { color: string }): ReactNode {
  return <span className="dot" style={{ background: props.color }} aria-hidden="true" />;
}

/** Hollow counterpart of {@link CarrierDot}, matching fixed wireless sites on the map. */
export function FwaDot(): ReactNode {
  return <span className="dot dot--fwa" style={{ borderColor: FWA_COLOR }} aria-hidden="true" />;
}
