// The pixel width of text in a picker's own font (13px, semibold), so a picker hugs what it says.
let measure: CanvasRenderingContext2D | null | undefined;
export const textWidth = (t: string) => { measure ??= document.createElement('canvas').getContext('2d'); if (!measure) return t.length * 8; measure.font = '600 13px system-ui, sans-serif'; return Math.ceil(measure.measureText(t).width); };
