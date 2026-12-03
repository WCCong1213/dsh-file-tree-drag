#!/usr/bin/env node
/**
 * Health check for dsh-file-tree-drag.
 *
 * Finds the running DSH instance by probing every local listening port for the
 * plugin's diagnostic route, then reports whether the browser half mounted and
 * what the last drag-drop actually did. Run this after a DSH upgrade, or when
 * dragging stops inserting paths.
 *
 *   node check.mjs
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const TIMEOUT_MS = 500;

async function listeningPorts() {
	const { stdout } = await exec("netstat", ["-ano"], { maxBuffer: 16 * 1024 * 1024 });
	const ports = new Set();
	for (const line of stdout.split(/\r?\n/)) {
		const match = line.trim().match(/^TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING/i);
		if (match !== null) ports.add(Number(match[1]));
	}
	return [...ports];
}

async function probe(port, path) {
	try {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, {
			signal: AbortSignal.timeout(TIMEOUT_MS)
		});
		if (!response.ok) return null;
		return await response.json();
	} catch {
		return null;
	}
}

/** Probe every port at once; a sequential walk can take seconds on a busy machine. */
async function findInstance(ports) {
	const results = await Promise.all(
		ports.map(async (port) => ({ port, alive: await probe(port, "/file-tree-drag/alive") }))
	);
	return results.find((r) => r.alive !== null && typeof r.alive.alive === "boolean") ?? null;
}

function formatTime(ms) {
	if (typeof ms !== "number" || ms === 0) return "从未";
	return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

const ports = await listeningPorts();
const instance = await findInstance(ports);

if (instance === null) {
	console.log("✗ 没有找到可响应的 DSH 实例（或插件未加载）");
	console.log(`  已探测 ${ports.length} 个本地监听端口`);
	console.log("  排查：1) DSH 是否在运行  2) package.json 里是否还有 dsh-file-tree-drag 依赖与 bundles 条目");
	process.exit(1);
}

const { port, alive } = instance;
console.log(`✓ DSH 实例端口 ${port}`);
console.log(`  客户端半边：${alive.alive ? "已加载" : "未加载"}`);
console.log(`  最近心跳：${formatTime(alive.lastPing)}（共 ${alive.pingCount} 次）`);

const logs = await probe(port, "/file-tree-drag/log");
const entries = logs?.logs ?? [];
if (entries.length === 0) {
	console.log("\n  尚无拖放记录 — 打开「工作区文件」面板拖一个文件后再跑一次。");
	console.log("  若拖了仍无记录：DOM 契约可能已变化（[data-files-entry] / data-files-path）。");
	process.exit(0);
}

console.log("\n最近拖放记录：");
for (const entry of entries.slice(-6)) {
	const when = formatTime(entry.t);
	if (entry.stage === "boot") {
		console.log(`  [${when}] boot  客户端版本=${entry.detail?.version ?? "?"}`);
	} else if (entry.stage === "drop") {
		const detail = entry.detail ?? {};
		console.log(`  [${when}] drop  路径=${detail.path ?? "(空)"} 来源=${detail.fromTransfer ? "拖拽数据" : "页面暂存"}`);
	} else if (entry.stage === "insert") {
		const detail = entry.detail ?? {};
		const where = detail.editable?.caret ?? detail.via;
		console.log(`  [${when}] insert 方式=${detail.via} 落点=${where ?? "?"}`);
	} else if (entry.stage === "contract-miss") {
		const detail = entry.detail ?? {};
		console.log(`  [${when}] contract-miss 文件树行标记疑似改名（同类元素 ${detail.candidates ?? "?"} 个）`);
	} else {
		console.log(`  [${when}] ${entry.stage} ${JSON.stringify(entry.detail)}`);
	}
}
