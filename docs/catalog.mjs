const EXERCISES = [
  {
    name: "버피 테스트",
    cat: "전신 고강도",
    desc: "손을 바닥에 짚고 두 발을 뒤로 보낸 뒤 다시 일어서세요.",
    kcal: 18,
    pts: 95,
  },
  {
    name: "마운틴 클라이머",
    cat: "유산소/코어",
    desc: "푸시업 자세에서 무릎을 가슴 쪽으로 번갈아 당기세요.",
    kcal: 15,
    pts: 85,
  },
  {
    name: "점프 스쿼트",
    cat: "하체 파워",
    desc: "스쿼트 후 가볍게 점프하고 무릎을 굽혀 착지하세요.",
    kcal: 14,
    pts: 80,
  },
  {
    name: "플랭크 숄더 탭",
    cat: "코어 안정성",
    desc: "플랭크 자세에서 반대 어깨를 번갈아 터치하세요.",
    kcal: 11,
    pts: 70,
  },
  {
    name: "점핑 런지",
    cat: "하체/밸런스",
    desc: "런지 자세에서 앞뒤 다리를 교대로 바꾸세요.",
    kcal: 16,
    pts: 88,
  },
  {
    name: "하이 니즈",
    cat: "전신 유산소",
    desc: "제자리에서 무릎을 번갈아 골반 높이로 들어 올리세요.",
    kcal: 13,
    pts: 75,
  },
  {
    name: "스케이터 점프",
    cat: "민첩성",
    desc: "좌우로 이동하며 한 발로 균형을 잡으세요.",
    kcal: 14,
    pts: 78,
  },
];

export const DEFAULT_CONFIG = { version: 1, reviewSeconds: 5, exercises: EXERCISES };
