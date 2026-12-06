import nextVitals from "eslint-config-next/core-web-vitals";
import tseslint from "typescript-eslint";

const eslintConfig = [
  // Build output lives in .next.nosync (custom distDir); don't lint it.
  { ignores: [".next.nosync/**"] },
  ...nextVitals,

  // 한능검이 백지 복습의 기본 회원 정책을 무심코 가져오는 것을 막는다.
  {
    files: ["app/kichul/**/*.{ts,tsx}", "app/api/kichul/**/*.{ts,tsx}", "lib/kichul/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["**/db/users"],
          importNames: ["findUserById", "skipOnboarding"],
          message: "한능검은 findKichulUserById로 조회하고 신규 가입을 생략하지 마세요. 백지 복습 기본 정책을 적용하면 안 됩니다.",
        }, {
          group: ["**/components/SignupOnboarding"],
          importNames: ["default"],
          message: "한능검은 KichulSignupOnboarding 화면을 사용하세요. 공통 가입 UI 변경에 종속되면 안 됩니다.",
        }],
      }],
    },
  },

  // k6 스크립트는 Node가 아니라 k6 런타임에서 돈다(SCRUM-464). __ENV·open 같은 전역은
  // k6가 주입하므로 여기서 선언해 둔다. 이 파일들은 tsconfig 대상이 아니라 typecheck를
  // 받지 않으니, lint가 오타를 잡는 유일한 자동 방어선이다.
  {
    files: ["scripts/load/k6/**/*.js"],
    languageOptions: {
      globals: {
        __ENV: "readonly",
        __VU: "readonly",
        __ITER: "readonly",
        open: "readonly",
      },
    },
    rules: {
      "no-undef": "error",
    },
  },

  // 타입 인지 lint (SCRUM-337). Postgres 전환(SCRUM-324)에서 DB 접근자가 전부
  // async가 됐을 때 await 누락 18곳이 lint·typecheck·test·build를 전부 통과해
  // 운영까지 나갔다(SCRUM-335, SCRUM-336). tsc는 `if (!promise)`를 합법으로 보고
  // `NextResponse.json()`은 any를 받으므로, 타입을 아는 lint가 유일한 자동 방어선이다.
  //
  // 서버 코드에만 건다 — 타입 인지 lint는 느리고, 이 부류의 버그는 라우트·DB 계층에서 난다.
  {
    files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "scripts/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      // 결과를 안 쓰고 버려진 Promise — 조용히 유실되는 쓰기 작업을 잡는다.
      "@typescript-eslint/no-floating-promises": "error",
      // Promise를 조건문에 그대로 쓰는 것 — `if (!sessionReport(...))`처럼
      // Promise가 항상 truthy라 404 분기를 통째로 건너뛰던 그 형태다.
      //
      // checksVoidReturn은 끈다. React의 onClick={async () => …}는 이 프로젝트에서
      // 의도된 관용구인데 그걸 전부 오류로 만들면 정작 중요한 두 검사가 묻힌다.
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: false },
      ],
    },
  },
];

export default eslintConfig;
