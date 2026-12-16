// A small synthetic dataset for tests. Every name here is FICTIONAL except where marked "public list pattern",
// which only imitates the shape of official records. No real customer data.
export const MINI = {
  schema: "hugo-ts-dataset/2",
  version: "test-2026-12-16",
  generated_at: "2026-12-16T00:00:00Z",
  sources: [{ id: "test_src", name: "Test List", authority: "Test Authority" }],
  records: [
    { id: "t:1", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Zorvath Heavy Industries LLC", a: ["Zorvath Industrial Group", "ZHI"], c: ["IR"], prog: "TEST-1", ids: [["email", "sales@zorvath-hi.example"], ["web", "zorvath-hi.example"], ["phone", "+98 21 5555 0101"]], sid: "1" },
    { id: "t:2", src: "test_src", list: "Test List", auth: "Test Authority", t: "person", n: "Ivan Petrovich Kuzmenkov", a: ["Иван Петрович Кузьменков", "Ivan Kuzmenkoff"], c: ["RU"], dob: ["1968-03-14"], sid: "2" },
    { id: "t:3", src: "test_src", list: "Test List", auth: "Test Authority", t: "vessel", n: "OCEAN QUARTZ", a: ["QUARTZ STAR"], c: ["KP"], ids: [["imo", "9074729"]], sid: "3" },
    { id: "t:4", src: "test_src", list: "Test List", auth: "Test Authority", t: "person", n: "Muhammad Rahimullah Tareen", a: [], c: ["AF"], dob: ["1975"], sid: "4" },
    { id: "t:5", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Velmora Shipping Company Limited", a: ["Velmora Marine"], c: ["AE"], ids: [["reg", "CN-778812"]], sid: "5" },
    { id: "t:6", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Global Trading", a: [], c: ["SY"], sid: "6" },
    { id: "t:7", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Sovkrastflot", a: ["Sov Krast Flot"], c: ["RU"], sid: "7" },
    { id: "t:8", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Λάμδα Ναυτιλιακή", a: ["Lamda Naftiliaki"], c: ["GR"], sid: "8" },
    { id: "t:9", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Zorvath Heavy Industries LLC", a: [], c: ["IR"], sid: "9" },
  ],
};
