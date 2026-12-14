declare module 'cliui' {
  export interface Column {
    text: string
    width?: number
    align?: 'left' | 'right' | 'center'
    padding?: [number, number, number, number]
    border?: boolean
  }

  export interface UI {
    div(...args: (string | Column)[]): void
    span(...args: (string | Column)[]): void
    toString(): string
    resetOutput(): void
  }

  export interface UIOptions {
    width?: number
    wrap?: boolean
  }

  export default function cliui(opts?: UIOptions): UI
}
