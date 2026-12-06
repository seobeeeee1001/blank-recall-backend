# Agent Workflow

- Before committing, run the verification commands relevant to the task scope (`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`). `npm run ci` runs all of CI's steps in CI's order and stops where CI would, including `npm run test:postgres` — which needs a database, so it is otherwise never run locally even though PGlite cannot reproduce the first-submission races it covers. Prefer it when the change is not narrowly scoped, and when GitHub Actions is unavailable it is the only green verdict there is. `npm run ci:docker` runs `ci.yml` itself through act in a Linux container (clean `npm ci`, case-sensitive filesystem, the workflow's own postgres service) — use it when a change could behave differently on Linux; it needs `brew install act` and at least 16GB of Docker Desktop memory. `npm run hooks:install` wires it to a `pre-push` hook (one-time, per clone; `npm run hooks:uninstall` to undo, `SKIP_CI=1 git push` for one push) so the check happens right before a PR exists. The hook blocks the push when a step fails, but only warns when a step could not run at all (no Docker) — otherwise every Docker-less day trains you to bypass it.
- `npm run knip` (part of `npm run ci`) fails on unused files, exports and types. Delete what nothing uses; drop `export` from what only its own file uses. If something is used in a way Knip cannot see (a path string passed to a child process, a Figma plugin script), fix `knip.json` instead of keeping a dead export.
- The pre-push hook also runs `npm run verify:plan` (rules in `scripts/_verify-plan.mts`). It warns when a branch adds more than 500 source lines (split it) and blocks the push when `db/migrations/` changed but `test:postgres` could not run (`npm run ci` exit 3) — start Docker and push again. Run it yourself before opening a PR.

## Shared service boundaries

- `/kichul` 한능검과 백지 복습은 별도 서비스다. 인증·DB를 공유한다는 이유로 가입·광고·분석·UI·결제 정책을 함께 변경하지 않는다. 사용자가 대상 서비스를 명시하면 그 서비스에만 적용한다. 백지 복습에서 만든 기능·정책을 한능검에 자동 적용하지 않는다.
- 가입 정책은 `lib/auth/productPolicy.ts`에서 제품별로 명시한다. 광고 유입 온보딩 생략은 **백지 복습에만** 적용한다. 한능검은 광고 유입을 포함해 프로필이 없는 회원에게 이름 입력을 요구하고, 백지 복습의 기존 생략 이력을 인정하지 않는다. 출생 연도는 백지 복습만 받고 한능검은 받지 않는다.
- 신규 정책을 기존 이용자에게 소급해 입력창을 띄우지 않는다. 기존에 가입을 생략하고 한능검을 이용한 회원은 `048_kichul_signup_boundary`에서 한 번만 기록한 `kichul_onboarding_exempt`로 보호한다. 신규 회원에게 이 면제를 부여하거나 백지 복습만 쓰던 회원에게 확대하지 않는다.
- 한능검 이름 입력 화면은 `app/kichul/KichulSignupOnboarding.tsx`를 사용하며 백지 복습의 `SignupOnboarding` 화면을 재사용하지 않는다.
- 한능검 서버의 회원 조회는 `findKichulUserById`를 사용한다. 공통 세션·출생 연도 API 호출은 `product=kichul`을 전달한다. 공통 OAuth 호출은 복귀 목적지의 제품을 명시한다.
- 공통 인증·회원 DB·가입 컴포넌트·세션·결제·분석 코드를 바꿀 때 두 서비스의 영향을 확인하고 `npm run test:service-contracts`를 실행한다. 새 공통 정책은 두 서비스의 동작을 함께 검증하는 회귀 테스트를 추가한다. 전체 CI의 `npm test`에도 계약 테스트가 포함된다.
