package im

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
)

// 飞书官方 WebSocket 长连接协议 pbbp2（Protobuf Binary Protocol v2）零依赖编解码器。
// 严格对应 larksuite/oapi-sdk-go/v3/ws/pb 定义：
//
//	message Header { string key = 1; string value = 2; }
//	message Frame {
//	  uint64 seq_id = 1;
//	  uint64 log_id = 2;
//	  int32  service = 3;
//	  int32  method = 4;          // 0 = control (ping/pong), 1 = data (event/card)
//	  repeated Header headers = 5;
//	  string payload_encoding = 6;
//	  string payload_type = 7;
//	  bytes  payload = 8;
//	  string log_id_new = 9;
//	}

const (
	pbbp2FrameControl int32 = 0
	pbbp2FrameData    int32 = 1

	pbbp2WireVarint = 0
	pbbp2Wire64Bit  = 1
	pbbp2WireBytes  = 2
	pbbp2Wire32Bit  = 5
)

type pbbp2Header struct {
	Key   string
	Value string
}

type pbbp2Frame struct {
	SeqID           uint64
	LogID           uint64
	Service         int32
	Method          int32
	Headers         []pbbp2Header
	PayloadEncoding string
	PayloadType     string
	Payload         []byte
	LogIDNew        string
}

func (f *pbbp2Frame) headerValue(key string) string {
	for _, h := range f.Headers {
		if h.Key == key {
			return h.Value
		}
	}
	return ""
}

func (f *pbbp2Frame) setHeader(key, value string) {
	for i := range f.Headers {
		if f.Headers[i].Key == key {
			f.Headers[i].Value = value
			return
		}
	}
	f.Headers = append(f.Headers, pbbp2Header{Key: key, Value: value})
}

func appendTag(dst []byte, fieldNum uint64, wireType uint64) []byte {
	return binary.AppendUvarint(dst, (fieldNum<<3)|wireType)
}

func appendBytesField(dst []byte, fieldNum uint64, b []byte) []byte {
	if len(b) == 0 {
		return dst
	}
	dst = appendTag(dst, fieldNum, pbbp2WireBytes)
	dst = binary.AppendUvarint(dst, uint64(len(b)))
	return append(dst, b...)
}

func appendStringField(dst []byte, fieldNum uint64, s string) []byte {
	if s == "" {
		return dst
	}
	dst = appendTag(dst, fieldNum, pbbp2WireBytes)
	dst = binary.AppendUvarint(dst, uint64(len(s)))
	return append(dst, s...)
}

func appendVarintField(dst []byte, fieldNum uint64, v uint64) []byte {
	if v == 0 {
		return dst
	}
	dst = appendTag(dst, fieldNum, pbbp2WireVarint)
	return binary.AppendUvarint(dst, v)
}

func marshalPBBP2Header(h pbbp2Header) []byte {
	var b []byte
	b = appendStringField(b, 1, h.Key)
	b = appendStringField(b, 2, h.Value)
	return b
}

func (f *pbbp2Frame) Marshal() []byte {
	var b []byte
	b = appendVarintField(b, 1, f.SeqID)
	b = appendVarintField(b, 2, f.LogID)
	if f.Service != 0 {
		b = appendVarintField(b, 3, uint64(int64(f.Service)))
	}
	if f.Method != 0 {
		b = appendVarintField(b, 4, uint64(int64(f.Method)))
	}
	for _, h := range f.Headers {
		hb := marshalPBBP2Header(h)
		b = appendTag(b, 5, pbbp2WireBytes)
		b = binary.AppendUvarint(b, uint64(len(hb)))
		b = append(b, hb...)
	}
	b = appendStringField(b, 6, f.PayloadEncoding)
	b = appendStringField(b, 7, f.PayloadType)
	b = appendBytesField(b, 8, f.Payload)
	b = appendStringField(b, 9, f.LogIDNew)
	return b
}

func unmarshalPBBP2Header(data []byte) (pbbp2Header, error) {
	var h pbbp2Header
	for len(data) > 0 {
		tag, n := binary.Uvarint(data)
		if n <= 0 {
			return h, errors.New("invalid protobuf header tag")
		}
		data = data[n:]
		fieldNum := tag >> 3
		wireType := tag & 7
		if wireType == pbbp2WireBytes {
			l, ln := binary.Uvarint(data)
			if ln <= 0 || l > uint64(len(data)-ln) {
				return h, errors.New("truncated protobuf header bytes")
			}
			val := data[ln : ln+int(l)]
			data = data[ln+int(l):]
			switch fieldNum {
			case 1:
				h.Key = string(val)
			case 2:
				h.Value = string(val)
			}
			continue
		}
		rest, err := skipProtobufField(data, wireType)
		if err != nil {
			return h, err
		}
		data = rest
	}
	return h, nil
}

func unmarshalPBBP2Frame(data []byte) (*pbbp2Frame, error) {
	f := &pbbp2Frame{}
	for len(data) > 0 {
		tag, n := binary.Uvarint(data)
		if n <= 0 {
			return nil, errors.New("invalid protobuf frame tag")
		}
		data = data[n:]
		fieldNum := tag >> 3
		wireType := tag & 7
		switch fieldNum {
		case 1:
			if wireType != pbbp2WireVarint {
				return nil, fmt.Errorf("unexpected wire type %d for seq_id", wireType)
			}
			v, vn := binary.Uvarint(data)
			if vn <= 0 {
				return nil, errors.New("invalid seq_id varint")
			}
			f.SeqID = v
			data = data[vn:]
		case 2:
			if wireType != pbbp2WireVarint {
				return nil, fmt.Errorf("unexpected wire type %d for log_id", wireType)
			}
			v, vn := binary.Uvarint(data)
			if vn <= 0 {
				return nil, errors.New("invalid log_id varint")
			}
			f.LogID = v
			data = data[vn:]
		case 3:
			if wireType != pbbp2WireVarint {
				return nil, fmt.Errorf("unexpected wire type %d for service", wireType)
			}
			v, vn := binary.Uvarint(data)
			if vn <= 0 {
				return nil, errors.New("invalid service varint")
			}
			f.Service = int32(v)
			data = data[vn:]
		case 4:
			if wireType != pbbp2WireVarint {
				return nil, fmt.Errorf("unexpected wire type %d for method", wireType)
			}
			v, vn := binary.Uvarint(data)
			if vn <= 0 {
				return nil, errors.New("invalid method varint")
			}
			f.Method = int32(v)
			data = data[vn:]
		case 5:
			if wireType != pbbp2WireBytes {
				return nil, fmt.Errorf("unexpected wire type %d for headers", wireType)
			}
			l, ln := binary.Uvarint(data)
			if ln <= 0 || l > uint64(len(data)-ln) {
				return nil, errors.New("truncated headers field")
			}
			hb := data[ln : ln+int(l)]
			data = data[ln+int(l):]
			h, err := unmarshalPBBP2Header(hb)
			if err != nil {
				return nil, err
			}
			f.Headers = append(f.Headers, h)
		case 6:
			if wireType != pbbp2WireBytes {
				return nil, fmt.Errorf("unexpected wire type %d for payload_encoding", wireType)
			}
			l, ln := binary.Uvarint(data)
			if ln <= 0 || l > uint64(len(data)-ln) {
				return nil, errors.New("truncated payload_encoding")
			}
			f.PayloadEncoding = string(data[ln : ln+int(l)])
			data = data[ln+int(l):]
		case 7:
			if wireType != pbbp2WireBytes {
				return nil, fmt.Errorf("unexpected wire type %d for payload_type", wireType)
			}
			l, ln := binary.Uvarint(data)
			if ln <= 0 || l > uint64(len(data)-ln) {
				return nil, errors.New("truncated payload_type")
			}
			f.PayloadType = string(data[ln : ln+int(l)])
			data = data[ln+int(l):]
		case 8:
			if wireType != pbbp2WireBytes {
				return nil, fmt.Errorf("unexpected wire type %d for payload", wireType)
			}
			l, ln := binary.Uvarint(data)
			if ln <= 0 || l > uint64(len(data)-ln) {
				return nil, errors.New("truncated payload")
			}
			buf := make([]byte, int(l))
			copy(buf, data[ln:ln+int(l)])
			f.Payload = buf
			data = data[ln+int(l):]
		case 9:
			if wireType != pbbp2WireBytes {
				return nil, fmt.Errorf("unexpected wire type %d for log_id_new", wireType)
			}
			l, ln := binary.Uvarint(data)
			if ln <= 0 || l > uint64(len(data)-ln) {
				return nil, errors.New("truncated log_id_new")
			}
			f.LogIDNew = string(data[ln : ln+int(l)])
			data = data[ln+int(l):]
		default:
			rest, err := skipProtobufField(data, wireType)
			if err != nil {
				return nil, err
			}
			data = rest
		}
	}
	return f, nil
}

func skipProtobufField(data []byte, wireType uint64) ([]byte, error) {
	switch wireType {
	case pbbp2WireVarint:
		_, n := binary.Uvarint(data)
		if n <= 0 {
			return nil, errors.New("invalid varint while skipping")
		}
		return data[n:], nil
	case pbbp2Wire64Bit:
		if len(data) < 8 {
			return nil, errors.New("truncated 64-bit field")
		}
		return data[8:], nil
	case pbbp2WireBytes:
		l, n := binary.Uvarint(data)
		if n <= 0 || l > uint64(len(data)-n) || l > math.MaxInt32 {
			return nil, errors.New("truncated length-delimited field")
		}
		return data[n+int(l):], nil
	case pbbp2Wire32Bit:
		if len(data) < 4 {
			return nil, errors.New("truncated 32-bit field")
		}
		return data[4:], nil
	default:
		return nil, fmt.Errorf("unsupported protobuf wire type %d", wireType)
	}
}
