# Third-Party Licenses & Attributions

This document lists third-party fonts, assets, and bundled/build-time dependencies included in or redistributed with `paperwork-runtime`, along with their required license texts and attributions.

---

## 1. FreesentationVF (SIL Open Font License 1.1)

- **Usage**: Embedded WOFF2 subset (`Freesentation Workflow`) in `server/src/flowmap-assets/template.html` and `docs/flowmap/flowmap.html`.
- **Copyright**: `Copyright © 2024 PT&`
- **License**: SIL Open Font License, Version 1.1 (`OFL-1.1`)

```text
Copyright © 2024 PT&

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
https://openfontlicense.org

-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font
name as presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any Modified
Version, except to acknowledge the contribution(s) of the Copyright
Holder(s) and the Author(s) or with their explicit written permission.

5) The Font Software, modified or unmodified, in part or in whole, must
be distributed entirely under this license, and must not be distributed
under any other license. The requirement for fonts to remain under this
license does not apply to any document created using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## 2. Twemoji SVG Graphics (CC-BY-4.0)

- **Usage**: Inlined role icon SVG paths in `server/src/routes/org-chart-svg.ts` (modified: extracted inner `<path>` elements from upstream Twemoji SVGs).
- **Copyright**: `Copyright 2020 Twitter, Inc and other contributors`
- **Source**: <https://github.com/twitter/twemoji>
- **License**: Creative Commons Attribution 4.0 International (`CC-BY-4.0`), <https://creativecommons.org/licenses/by/4.0/>

---

## 3. caniuse-lite (CC-BY-4.0)

- **Usage**: Build-time browser-compatibility dataset used by tooling (`caniuse-lite`, derived from Can I use data by Alexis Deveria / Fyrd).
- **Source**: <https://caniuse.com> / <https://github.com/browserslist/caniuse-lite>
- **License**: Creative Commons Attribution 4.0 International (`CC-BY-4.0`), <https://creativecommons.org/licenses/by/4.0/>

---

## 4. Dual-Licensed / Weak-Copyleft Tooling Notes

- **`dompurify`**: Distributed under `(MPL-2.0 OR Apache-2.0)`. This repository elects the **Apache-2.0** license terms.
- **`lightningcss`**: Distributed under **MPL-2.0**. Used unmodified as a build-time CSS bundler/transformer; no modifications to `lightningcss` source files are made or distributed.

---

## 5. get-bb/bb (MIT License)

- **Usage**: Selective MIT-licensed patterns and modules adapted into Paperwork across Endpoint DPoP/proxy/route failover (`server/src/auth/dpop.ts`, `crates/bot-runtime/`), Central MCP Gateway & 4-CLI config importers (`server/src/services/mcp-gateway/`), two-way ratchet repo rules & render-invariant E2E probe (`scripts/check-repo-rules.mjs`, `tests/e2e/render-invariants/`), Provider Bridge delta assembler & parity harness (`packages/adapter-utils/src/provider-{bridge,parity}/`), pure persisted lifecycle state machine & Mermaid diagram generator (`packages/shared/src/lifecycle/`), plugin `:where()` CSS scoping / worker admission / CLI proxy (`packages/plugins/sdk/`, `server/src/services/plugin-worker-admission.ts`, `cli/src/`), and sandboxed inline-vis / annotations / opt-in workflow call cache / desktop keep-awake (`ui/src/components/{inline-vis,annotations}/`, `server/src/services/{inline-vis-assets.ts,workflow/workflow-call-cache.ts}`, `apps/paperwork-bot-desktop/src-tauri/src/keep_awake.rs`). Adapted portions remain available to recipients under the MIT License (they are not re-licensed), even though this repository as a whole is AGPL-3.0-only; individual adapted files carry attribution headers.
- **Copyright**: `Copyright (c) 2026 Michael Yong`
- **Source**: <https://github.com/get-bb/bb> (reference commit `34bc22724fcaad155c1386cd27febca1578750d7`)
- **License**: MIT License (full verbatim text below)

```text
MIT License

Copyright (c) 2026 Michael Yong

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 6. facebookincubator/muse-gadget-sdk (Apache License 2.0)

- **Usage**: Selective Apache-2.0-licensed modules adapted into Paperwork as the P0/P1 endpoint security bundle — Wave M1: `command_guard`, `command_guard_scope`, `audit_chain`, `owner_guard`, `secret_wipe`, `endpoint-command-approval`, `no-secret-format-in-logs`; Wave M2: `crash_report`, `tls_root_guard`, `line_redactor`, `dropin_commands`. Apache-2.0 is one-way compatible with the repository-wide `AGPL-3.0-only`; adapted portions remain licensed Apache-2.0 under §4(b) (they are NOT re-licensed).
- **Copyright**: `Copyright (c) Meta Platforms, Inc. and affiliates.`
- **Source**: <https://github.com/facebookincubator/muse-gadget-sdk> (pinned commit `9375b45988fd8ddf3cf4eaae10ed5a9f402599a8`)
- **License**: Apache License, Version 2.0 — full verbatim text in [`licenses/Apache-2.0.txt`](licenses/Apache-2.0.txt)
- **Exclusions**: Strictly excluded from the Apache-2.0 adoption and NOT adopted: `esp32/avatar/` (Jollybot avatar — excluded from Apache-2.0), `esp32/tests/vectors/h264/regress/` (CC-BY-3.0), `muse_font_emoji_16.c` (CC-BY-4.0), bundled fonts (`OFL-1.1`), `web-flasher/vendor/` (`GPL-2.0-or-later`), and `x264` (`GPL-2.0`).
