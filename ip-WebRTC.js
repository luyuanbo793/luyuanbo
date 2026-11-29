// ==UserScript==
// @name         浏览器隐私防护：时区、语言与 WebRTC
// @namespace    local.browser.privacy
// @version      1.0.0
// @description  修改 JS 读取到的时区和语言，并阻止 WebRTC IP 泄漏
// @match        *://*/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    /* ======================== 配置区 ======================== */

    // 建议与你的实际网络出口地区保持一致
    const FAKE_TIME_ZONE = 'America/New_York';

    // 第一项为 navigator.language，完整数组为 navigator.languages
    const FAKE_LANGUAGES = Object.freeze(['en-US', 'en']);

    /*
     * block：完全禁止网页创建 WebRTC 连接，防泄漏最严格
     * relay：仅允许 TURN 中继，可能影响语音、视频和 P2P 功能
     */
    const WEBRTC_MODE = 'block';

    /*
     * 如果你的目标是固定成中国时区和中文，可改为：
     * const FAKE_TIME_ZONE = 'Asia/Shanghai';
     * const FAKE_LANGUAGES = Object.freeze(['zh-CN', 'zh']);
     */

    /* ======================== 浏览器语言 ======================== */

    function overrideNavigatorProperty(property, getter) {
        const targets = [navigator];

        if (typeof Navigator !== 'undefined' && Navigator.prototype) {
            targets.push(Navigator.prototype);
        }

        for (const target of targets) {
            try {
                Object.defineProperty(target, property, {
                    configurable: true,
                    enumerable: true,
                    get: getter
                });
            } catch (_) {
                // 某些浏览器属性不可重定义时忽略
            }
        }
    }

    overrideNavigatorProperty('language', function () {
        return FAKE_LANGUAGES[0];
    });

    overrideNavigatorProperty('languages', function () {
        return FAKE_LANGUAGES;
    });

    /* ======================== Intl 时区与默认语言 ======================== */

    const NativeDateTimeFormat = Intl.DateTimeFormat;

    function protectDateTimeFormatArguments(args) {
        const protectedArgs = Array.from(args);

        // 只在网页未显式指定语言时替换默认语言
        if (protectedArgs[0] === undefined) {
            protectedArgs[0] = FAKE_LANGUAGES[0];
        }

        let options;

        if (protectedArgs[1] == null) {
            options = {};
        } else {
            options = Object.assign({}, protectedArgs[1]);
        }

        // 网页显式指定 timeZone 时予以保留
        if (options.timeZone === undefined) {
            options.timeZone = FAKE_TIME_ZONE;
        }

        protectedArgs[1] = options;
        return protectedArgs;
    }

    const ProtectedDateTimeFormat = new Proxy(NativeDateTimeFormat, {
        construct(target, args) {
            return Reflect.construct(
                target,
                protectDateTimeFormatArguments(args)
            );
        },

        apply(target, thisArg, args) {
            return Reflect.apply(
                target,
                thisArg,
                protectDateTimeFormatArguments(args)
            );
        }
    });

    Object.defineProperty(Intl, 'DateTimeFormat', {
        configurable: true,
        writable: true,
        value: ProtectedDateTimeFormat
    });

    /* ======================== Date.getTimezoneOffset ======================== */

    // 用于计算目标时区的动态偏移，兼容夏令时
    const offsetFormatter = new NativeDateTimeFormat('en-US', {
        timeZone: FAKE_TIME_ZONE,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    });

    function getTargetTimezoneOffset(date) {
        const timestamp = date.getTime();

        if (!Number.isFinite(timestamp)) {
            return NaN;
        }

        const values = {};
        const parts = offsetFormatter.formatToParts(date);

        for (const part of parts) {
            if (part.type !== 'literal') {
                values[part.type] = part.value;
            }
        }

        const localTimeAsUTC = Date.UTC(
            Number(values.year),
            Number(values.month) - 1,
            Number(values.day),
            Number(values.hour),
            Number(values.minute),
            Number(values.second)
        );

        const timestampWithoutMilliseconds =
            Math.floor(timestamp / 1000) * 1000;

        return (
            timestampWithoutMilliseconds - localTimeAsUTC
        ) / 60000;
    }

    Object.defineProperty(Date.prototype, 'getTimezoneOffset', {
        configurable: true,
        writable: true,
        value: function () {
            return getTargetTimezoneOffset(this);
        }
    });

    /* ======================== Date 本地化输出 ======================== */

    function protectLocaleMethod(methodName) {
        const nativeMethod = Date.prototype[methodName];

        if (typeof nativeMethod !== 'function') {
            return;
        }

        Object.defineProperty(Date.prototype, methodName, {
            configurable: true,
            writable: true,
            value: function (locales, options) {
                const protectedOptions = Object.assign(
                    {},
                    options || {}
                );

                if (protectedOptions.timeZone === undefined) {
                    protectedOptions.timeZone = FAKE_TIME_ZONE;
                }

                return nativeMethod.call(
                    this,
                    locales === undefined
                        ? FAKE_LANGUAGES[0]
                        : locales,
                    protectedOptions
                );
            }
        });
    }

    protectLocaleMethod('toLocaleString');
    protectLocaleMethod('toLocaleDateString');
    protectLocaleMethod('toLocaleTimeString');

    /* ======================== WebRTC 防泄漏 ======================== */

    function forceRelayConfiguration(config) {
        return Object.assign({}, config || {}, {
            iceTransportPolicy: 'relay'
        });
    }

    function protectWebRTCConstructor(constructorName) {
        const NativeRTCPeerConnection = window[constructorName];

        if (typeof NativeRTCPeerConnection !== 'function') {
            return;
        }

        const ProtectedRTCPeerConnection = new Proxy(
            NativeRTCPeerConnection,
            {
                construct(target, args) {
                    if (WEBRTC_MODE === 'block') {
                        throw new DOMException(
                            'WebRTC has been blocked to prevent IP leakage.',
                            'NotAllowedError'
                        );
                    }

                    const protectedArgs = args.slice();
                    protectedArgs[0] =
                        forceRelayConfiguration(args[0]);

                    const peerConnection = Reflect.construct(
                        target,
                        protectedArgs
                    );

                    // 防止网页之后重新设置成 iceTransportPolicy: "all"
                    if (
                        typeof peerConnection.setConfiguration ===
                        'function'
                    ) {
                        const nativeSetConfiguration =
                            peerConnection.setConfiguration;

                        Object.defineProperty(
                            peerConnection,
                            'setConfiguration',
                            {
                                configurable: true,
                                writable: true,
                                value: function (config) {
                                    return nativeSetConfiguration.call(
                                        this,
                                        forceRelayConfiguration(config)
                                    );
                                }
                            }
                        );
                    }

                    return peerConnection;
                }
            }
        );

        Object.defineProperty(window, constructorName, {
            configurable: true,
            writable: true,
            value: ProtectedRTCPeerConnection
        });
    }

    protectWebRTCConstructor('RTCPeerConnection');
    protectWebRTCConstructor('webkitRTCPeerConnection');
    protectWebRTCConstructor('mozRTCPeerConnection');
})();
