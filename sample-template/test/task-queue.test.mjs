import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskQueue } from "../src/task-queue.ts";

test("tracks the number of queued tasks", () => {
  const queue = new TaskQueue(3);
  queue.enqueue("build");
  assert.equal(queue.size, 1);
});

test("reports whether a task was accepted", () => {
  assert.equal(new TaskQueue(1).enqueue("build"), true);
});

test("delivers tasks in FIFO order", () => {
  const queue = new TaskQueue(3);
  queue.enqueue("build");
  queue.enqueue("deploy");
  assert.equal(queue.dequeue(), "build");
  assert.equal(queue.dequeue(), "deploy");
});

test("returns undefined when the queue is empty", () => {
  assert.equal(new TaskQueue(1).dequeue(), undefined);
});

test("rejects new tasks at capacity", () => {
  const queue = new TaskQueue(1);
  queue.enqueue("build");
  assert.equal(queue.enqueue("deploy"), false);
});
