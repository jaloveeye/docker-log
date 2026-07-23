# Docker Log Viewer

실행 중인 Docker 컨테이너를 목록에서 선택하거나 컨테이너 ID·이름을 직접
입력해, 최근 로그와 새로 생성되는 로그를 브라우저에서 확인하는 작은 웹
도구입니다.

## 요구 사항

- Node.js 20 이상
- Docker CLI
- 실행 사용자에게 Docker daemon 접근 권한이 있어야 합니다.

현재 사용자에게 권한이 있는지는 다음 명령으로 확인할 수 있습니다.

```bash
docker ps
```

## 실행

```bash
npm start
```

기본적으로 모든 네트워크 인터페이스의 3000번 포트에서 실행됩니다.

```text
http://서버-IP:3000
```

주소와 포트를 바꾸려면 환경변수를 지정합니다.

```bash
HOST=127.0.0.1 PORT=8080 npm start
```

## 로컬 AI 로그 분석과 설정

OpenAI 호환 vLLM, llama.cpp, Ollama `/v1` 엔드포인트를 여러 개 등록할 수
있습니다. LLM 연결과 분석 프로필은 화면의 `LLM 설정`에서 관리합니다.
분석 프로필마다 연결, 모델, 기본 분석 지시문을 지정하고 분석 화면에서
프로필을 선택합니다.

설정 변경만 별도 비밀번호로 보호합니다.

```bash
SETTINGS_PASSWORD='충분히-긴-설정-비밀번호' npm start
```

기존 환경변수는 설정 파일이 없는 최초 시작 시 기본 연결과 프로필로
가져옵니다.

```bash
LLM_BASE_URL='http://127.0.0.1:8000/v1' \
LLM_MODEL='local-model' \
LLM_API_KEY='vLLM-API-키' \
npm start
```

연결 정보는 `.data/llm-config.json`에 `0600` 권한으로 저장합니다. API 키는
브라우저에 반환하지 않으며 API 키가 없는 로컬 엔드포인트도 사용할 수
있습니다.

AI 분석은 최근 로그 최대 200줄만 사용하며 Authorization, API 키, 토큰,
비밀번호, JWT 등 일반적인 민감정보 패턴을 서버에서 마스킹한 후 모델에
전달합니다.

자동 분석은 주기적으로 모델을 호출하지 않습니다. 새 오류, 60초 안에 3회
반복되는 같은 경고, 2분 안에 3회 반복되는 completion API의 401/403을
감지할 때만 실행됩니다. 분석 요청이 만든 vLLM 로그는 다시 자동 분석을
유발하지 않습니다.

## systemd 자동 실행

배포 파일은 `deploy/`에 있습니다. 실제 설치에는 root 권한이 필요합니다.

```bash
sudo install -m 0644 deploy/docker-log-viewer.service /etc/systemd/system/
sudo install -m 0600 deploy/docker-log-viewer.env.example /etc/docker-log-viewer.env
sudo systemctl daemon-reload
sudo systemctl enable --now docker-log-viewer
```

`/etc/docker-log-viewer.env`의 `SETTINGS_PASSWORD`와 최초 LLM 환경변수를
실제 값으로 변경한 다음 서비스를 시작하세요.

```bash
systemctl status docker-log-viewer
journalctl -u docker-log-viewer -f
```

`sudo` 설치가 불가능한 환경에서는
`deploy/docker-log-viewer.user.service`를 사용자 systemd에 설치할 수
있습니다. 로그인 전부터 실행하려면 관리자가 한 번
`sudo loginctl enable-linger "$USER"`를 실행해야 합니다.

```bash
install -D -m 0644 deploy/docker-log-viewer.user.service \
  ~/.config/systemd/user/docker-log-viewer.service
systemctl --user daemon-reload
systemctl --user enable --now docker-log-viewer
loginctl enable-linger "$USER"
```

## 기능

- 실행 중인 컨테이너 목록 조회 및 새로고침
- 컨테이너 ID 또는 이름 직접 입력
- 최근 50~2,000줄 조회
- `docker logs --follow` 기반 실시간 스트리밍
- 로그 검색과 오류·경고·정보·디버그 레벨 필터
- 스트림을 유지하는 화면 일시정지, 자동 스크롤, 줄바꿈 전환
- 현재 보이는 로그 복사 및 전체 로그 다운로드
- stdout/stderr 구분, 밀리초 단위 수신 시각, 로그 지우기
- 여러 OpenAI 호환 로컬 LLM 연결과 분석 프로필 관리
- 프로필별 최신 결과를 동시에 보는 분석 보드
- `/models` 조회와 실제 chat completion을 분리한 모델 호출 테스트
- 새 프로필이나 모델·연결 변경 시 호출 테스트 성공 후에만 설정 저장
- 이상 신호 기반 자동 분석과 근거·추정 원인·권장 조치 구조화
- 자동 분석 진행 팝업, 선택 결과 유지, 최신 분석 자동 보기 전환
- 브라우저 탭 세션 동안 최근 AI 분석 결과 최대 20개 보관
- 헤더에서 RAM·GPU·온도·CPU·Swap·루트 디스크를 5초마다 표시
- 시스템 지표를 서버에서 한 번만 수집해 여러 브라우저에 공유
- CPU 사용률에 따라 속도가 달라지는 RunCat형 상태 아이콘
- 브라우저 연결 종료 시 Docker 로그 프로세스 자동 정리

## 테스트

```bash
npm test
```

## 보안 주의

로그 열람과 AI 분석에는 인증과 TLS가 없고 LLM 설정 변경만 비밀번호로
보호됩니다. HTTP에서는 설정 비밀번호도 네트워크상 암호화되지 않습니다.
컨테이너 로그에는 액세스 토큰, 요청 본문, 개인정보 등이 포함될 수 있으므로
신뢰할 수 있는 사내망에서만 실행하고 인터넷에 직접 노출하지 마세요.
