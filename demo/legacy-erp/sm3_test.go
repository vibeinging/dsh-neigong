package main

import "testing"

func TestSM3StandardVectors(t *testing.T) {
	if got := sm3Hex([]byte("abc")); got != "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0" {
		t.Fatalf("sm3(abc) = %s", got)
	}
	if got := sm3Hex(nil); got != "1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b" {
		t.Fatalf("sm3(empty) = %s", got)
	}
}
