"use strict";

Object.defineProperty(exports, "__esModule", {
  value: true
});
exports.FORWARDED_MANAGER_EVENTS = void 0;
/*
 *
 * (C) 2022 Jaakko Suutarla
 * MIT LICENCE
 *
 */

/**
 * Manager events that the transports re-emit for users. 'flushing' and
 * 'closing' are internal and too noisy to expose; 'closed' is not emitted by
 * the Manager in practice (its listener is removed before the socket closes).
 */
const FORWARDED_MANAGER_EVENTS = exports.FORWARDED_MANAGER_EVENTS = ['connected', 'retrying', 'dropped', 'close_timeout'];