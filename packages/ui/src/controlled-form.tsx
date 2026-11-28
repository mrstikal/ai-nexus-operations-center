'use client';

import type { ReactNode } from 'react';

export interface ControlledFieldProps {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly required?: boolean | undefined;
  readonly children: ReactNode;
}

export function ControlledField({
  id,
  label,
  hint,
  error,
  required,
  children,
}: ControlledFieldProps) {
  return (
    <div className="nexus-controlled-field">
      <label className="nexus-field__label" htmlFor={id}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      {children}
      {hint ? (
        <p className="nexus-field__hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="nexus-field__error" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface TextFieldProps {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly required?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly maxLength?: number | undefined;
  readonly placeholder?: string | undefined;
  readonly testId?: string | undefined;
}

export function TextField({
  id,
  label,
  value,
  onChange,
  hint,
  error,
  required,
  disabled,
  maxLength,
  placeholder,
  testId,
}: TextFieldProps) {
  return (
    <ControlledField id={id} label={label} hint={hint} error={error} required={required}>
      <input
        aria-describedby={hint ? `${id}-hint` : undefined}
        aria-invalid={error ? true : undefined}
        className="nexus-field__input"
        data-testid={testId}
        disabled={disabled}
        id={id}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        required={required}
        type="text"
        value={value}
      />
    </ControlledField>
  );
}

export interface NumberFieldProps {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly required?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly testId?: string | undefined;
}

export function NumberField({
  id,
  label,
  value,
  onChange,
  hint,
  error,
  required,
  disabled,
  min,
  max,
  testId,
}: NumberFieldProps) {
  return (
    <ControlledField id={id} label={label} hint={hint} error={error} required={required}>
      <input
        aria-describedby={hint ? `${id}-hint` : undefined}
        aria-invalid={error ? true : undefined}
        className="nexus-field__input"
        data-testid={testId}
        disabled={disabled}
        id={id}
        max={max}
        min={min}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        step={1}
        type="number"
        value={value}
      />
    </ControlledField>
  );
}

export interface TextAreaFieldProps {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly required?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly maxLength?: number | undefined;
  readonly rows?: number | undefined;
  readonly testId?: string | undefined;
}

export function TextAreaField({
  id,
  label,
  value,
  onChange,
  hint,
  error,
  required,
  disabled,
  maxLength,
  rows = 4,
  testId,
}: TextAreaFieldProps) {
  return (
    <ControlledField id={id} label={label} hint={hint} error={error} required={required}>
      <textarea
        aria-describedby={hint ? `${id}-hint` : undefined}
        aria-invalid={error ? true : undefined}
        className="nexus-field__input nexus-field__input--textarea"
        data-testid={testId}
        disabled={disabled}
        id={id}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        rows={rows}
        value={value}
      />
    </ControlledField>
  );
}

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectFieldProps {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly SelectOption[];
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly required?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly testId?: string | undefined;
}

export function SelectField({
  id,
  label,
  value,
  onChange,
  options,
  hint,
  error,
  required,
  disabled,
  testId,
}: SelectFieldProps) {
  return (
    <ControlledField id={id} label={label} hint={hint} error={error} required={required}>
      <select
        aria-describedby={hint ? `${id}-hint` : undefined}
        aria-invalid={error ? true : undefined}
        className="nexus-field__input"
        data-testid={testId}
        disabled={disabled}
        id={id}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        value={value}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </ControlledField>
  );
}

export interface ConfirmFieldProps {
  readonly id: string;
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly disabled?: boolean | undefined;
  readonly testId?: string | undefined;
}

export function ConfirmField({
  id,
  label,
  checked,
  onChange,
  disabled,
  testId,
}: ConfirmFieldProps) {
  return (
    <div className="nexus-controlled-field nexus-controlled-field--confirm">
      <input
        checked={checked}
        data-testid={testId}
        disabled={disabled}
        id={id}
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
      <label className="nexus-field__label" htmlFor={id}>
        {label}
      </label>
    </div>
  );
}
