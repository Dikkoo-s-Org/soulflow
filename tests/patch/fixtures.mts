

export const path = "src/example.mts";

export const sources = new Map([[path, { content: "original\nrepeat\nrepeat\n", mode: 0o644 }]]);

export const valid = { path, before: "original", after: "updated" };
